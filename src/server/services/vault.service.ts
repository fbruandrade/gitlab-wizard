import 'server-only';
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@/generated/prisma/client';
import {
  classifyVault,
  parseVaultPath,
  pidVarName,
  revokeIdsOf,
  targetKey,
  tokenVarName,
  validateVaultConfig,
  VAULT_DEFAULTS,
  type VarCheck,
  type VaultConfig,
  type VaultItem,
  type VaultToken,
} from '@/lib/vault-rules';
import { ActionError } from '@/server/action-result';
import { prisma } from '@/server/db';
import { GitLabClient } from '@/server/gitlab/client';
import { GitLabApiError } from '@/server/gitlab/errors';
import type { GitLabAccessToken, GitLabGroup, GitLabProject } from '@/server/gitlab/schemas';
import { logger } from '@/server/logger';
import { pool } from '@/server/pool';
import { recordAudit, recordAuditSafe } from './audit.service';
import { getScan, progressWriter } from './cleanup.service';
import { withGitLab, type Ctx } from './gitlab-token.service';

export const MAX_VAULT_ITEMS_PER_EXECUTION = 50;
const SCAN_MAX_AGE_MS = 6 * 3_600_000;
const CONFIG_KEY = 'vault.config';
const TARGETS_KEY = 'vault.targets';

// ── configuração (app_setting) ──────────────────────────────────────────────────────────────────────────────────
export async function getVaultConfig(): Promise<VaultConfig> {
  const row = await prisma.appSetting.findUnique({ where: { key: CONFIG_KEY } });
  const stored = (row?.value ?? {}) as Partial<VaultConfig>;
  const merged: VaultConfig = { ...VAULT_DEFAULTS, ...stored };
  return validateVaultConfig(merged) ? VAULT_DEFAULTS : merged;
}

export async function updateVaultConfig(
  ctx: { actor: { id: string; username?: string | null }; meta?: Ctx['meta'] },
  config: VaultConfig,
  reason?: string,
) {
  const err = validateVaultConfig(config);
  if (err) throw new ActionError('INVALID_SETTING', err);
  const before = await getVaultConfig();
  await prisma.appSetting.upsert({
    where: { key: CONFIG_KEY },
    create: { key: CONFIG_KEY, value: config as unknown as Prisma.InputJsonObject, updatedBy: ctx.actor.id },
    update: { value: config as unknown as Prisma.InputJsonObject, updatedBy: ctx.actor.id },
  });
  await recordAudit({
    action: 'SETTINGS_CHANGED',
    result: 'SUCCESS',
    actor: ctx.actor,
    meta: ctx.meta,
    reason,
    metadata: { setting: CONFIG_KEY, from: before as unknown as Prisma.InputJsonObject, to: config as unknown as Prisma.InputJsonObject },
  });
  return config;
}

// ── inspeção de um cofre (usada pela varredura e, de novo, imediatamente antes de aplicar) ──────────────────────
const toVaultToken = (t: GitLabAccessToken): VaultToken => ({
  id: t.id,
  name: t.name,
  scopes: t.scopes,
  accessLevel: t.access_level ?? null,
  createdAt: t.created_at ?? null,
  expiresAt: t.expires_at ?? null,
  lastUsedAt: t.last_used_at ?? null,
});

// ── grupo de destino ────────────────────────────────────────────────────────────────────────────────────────────
/** Indicação manual do grupo de destino, por aplicação (vale para todos os ambientes). Fica em `app_setting`. */
export interface VaultTarget {
  groupId: number;
  fullPath: string;
  setBy: string;
  setAt: string;
}
export type VaultTargets = Record<string, VaultTarget>;

export async function getVaultTargets(): Promise<VaultTargets> {
  const row = await prisma.appSetting.findUnique({ where: { key: TARGETS_KEY } });
  return (row?.value ?? {}) as unknown as VaultTargets;
}

type ResolvedTarget = { group: GitLabGroup; source: 'AUTO' | 'MANUAL' } | null;
/** Cache de destinos por aplicação durante uma varredura/execução + as indicações manuais vigentes. */
export interface TargetResolver {
  cache: Map<string, ResolvedTarget>;
  manual: VaultTargets;
}
export const targetResolver = (manual: VaultTargets = {}): TargetResolver => ({ cache: new Map(), manual });

/**
 * 1) Indicação manual, se houver (o grupo é relido: se sumiu, o cofre volta a ficar sem destino).
 * 2) Grupo RAIZ com o mesmo nome do projeto, por caminho exato. Qualquer outra coisa (inexistente, ou um id numérico que
 *    resolveu para outro grupo) → null: nunca adivinha.
 */
async function findTargetGroup(c: GitLabClient, app: string, r: TargetResolver): Promise<ResolvedTarget> {
  const k = targetKey(app);
  if (r.cache.has(k)) return r.cache.get(k)!;
  let out: ResolvedTarget = null;
  const manual = r.manual[k];
  if (manual) {
    const g = await c.findGroup(manual.groupId);
    out = g && g.id === manual.groupId ? { group: g, source: 'MANUAL' } : null;
  } else {
    const g = await c.findGroup(app);
    out = g && g.parent_id == null && g.full_path.toLowerCase() === k ? { group: g, source: 'AUTO' } : null;
  }
  r.cache.set(k, out);
  return out;
}

/** O valor de DEVOPS_* ainda é um token válido DESTE cofre? (usa o próprio valor; nada é guardado) */
async function checkDevopsValue(value: string, liveTokenId: number | null): Promise<VarCheck> {
  try {
    const self = await new GitLabClient(value).getCurrentToken();
    return liveTokenId !== null && self.id === liveTokenId ? 'OK' : 'MISMATCH';
  } catch (e) {
    return e instanceof GitLabApiError && e.code === 'GITLAB_TOKEN_INVALID' ? 'MISMATCH' : 'UNVERIFIED';
  }
}

export async function inspectProject(
  c: GitLabClient,
  project: Pick<GitLabProject, 'id' | 'path_with_namespace'>,
  config: VaultConfig,
  targets: TargetResolver,
  now = new Date(),
  force = false,
): Promise<VaultItem | null> {
  const parsed = parseVaultPath(project.path_with_namespace, config.rootGroup);
  if (!parsed) return null;
  const tokens = (await c.listProjectAccessTokens(project.id)).filter((t) => t.active && !t.revoked).map(toVaultToken);
  const target = await findTargetGroup(c, parsed.app, targets);
  const group = target?.group ?? null;

  let pid: VarCheck = 'MISSING';
  let devops: VarCheck = 'MISSING';
  let blockedReason: VaultItem['blockedReason'];
  if (group) {
    const [pidVar, devopsVar] = await Promise.all([
      c.getGroupVariable(group.id, pidVarName(parsed.env)),
      c.getGroupVariable(group.id, tokenVarName(parsed.env)),
    ]);
    if (pidVar) pid = pidVar.value == null ? 'UNVERIFIED' : pidVar.value.trim() === String(project.id) ? 'OK' : 'MISMATCH';
    if (devopsVar) {
      const live = tokens.filter((t) => !t.expiresAt || t.expiresAt.slice(0, 10) >= now.toISOString().slice(0, 10));
      devops = devopsVar.value ? await checkDevopsValue(devopsVar.value, live.length === 1 ? live[0]!.id : null) : 'UNVERIFIED';
    }
    if ([pidVar, devopsVar].some((v) => v && v.environment_scope !== '*')) blockedReason = 'VAR_SCOPE';
  }
  const item = classifyVault({
    now,
    config,
    projectId: project.id,
    projectPath: project.path_with_namespace,
    env: parsed.env,
    app: parsed.app,
    tokens,
    targetGroup: group ? { id: group.id, fullPath: group.full_path } : null,
    targetSource: target?.source,
    checks: { pid, devops },
    blockedReason,
    force,
  });
  return { ...item, checkedAt: now.toISOString() };
}

// ── varredura (dry-run) ─────────────────────────────────────────────────────────────────────────────────────────
export async function startVaultScan(ctx: Ctx, opts: { force?: boolean } = {}): Promise<{ scanId: string }> {
  const config = { ...(await getVaultConfig()), force: Boolean(opts.force) };
  const scanId = randomUUID();
  await prisma.adminScan.create({
    data: {
      id: scanId,
      kind: 'VAULT',
      actorUserId: ctx.actor.id,
      params: config as unknown as Prisma.InputJsonObject,
      progress: { phase: 'starting' },
    },
  });
  void runVaultScan(ctx, scanId).catch((e) =>
    logger.error({ scanId, err: e instanceof Error ? e.message : 'unknown' }, 'varredura do cofre falhou'),
  );
  return { scanId };
}

export const STATE_ORDER = [
  'EXPIRED',
  'NO_TOKEN',
  'EXPIRING',
  'OUT_OF_SYNC',
  'VARS_MISSING',
  'NO_TARGET_GROUP',
  'MULTIPLE_TOKENS',
  'UNVERIFIED',
  'OK',
];

const sortItems = (items: VaultItem[]) =>
  items.sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || a.projectPath.localeCompare(b.projectPath));

interface VaultSummary {
  projects: number;
  total: number;
  actionable: number;
  byState: Record<string, number>;
  inaccessible: { projectPath: string; code: string }[];
}
function summarize(items: VaultItem[], projects: number, inaccessible: VaultSummary['inaccessible']): VaultSummary {
  const byState: Record<string, number> = {};
  for (const it of items) byState[it.state] = (byState[it.state] ?? 0) + 1;
  return { projects, total: items.length, actionable: items.filter((i) => i.action).length, byState, inaccessible };
}

export async function runVaultScan(ctx: Ctx, scanId: string): Promise<void> {
  const scan = await prisma.adminScan.findUniqueOrThrow({ where: { id: scanId } });
  const { force, ...config } = scan.params as unknown as VaultConfig & { force?: boolean };
  const progress = progressWriter(scanId);
  try {
    const out = await withGitLab(ctx, 'VAULT_TOKENS', async (c) => {
      await progress({ phase: 'groups' }, true);
      const root = await c.findGroup(config.rootGroup);
      if (!root) throw new ActionError('VAULT_ROOT_NOT_FOUND');
      const projects: GitLabProject[] = [];
      for (const envGroup of await c.listSubgroups(root.id)) projects.push(...(await c.listGroupProjects(envGroup.id)));

      const groups = targetResolver(await getVaultTargets());
      const items: VaultItem[] = [];
      const inaccessible: { projectPath: string; code: string }[] = [];
      let done = 0;
      await progress({ phase: 'vaults', done: 0, total: projects.length }, true);
      await pool(projects, 4, async (p) => {
        try {
          const it = await inspectProject(c, p, config, groups, new Date(), force);
          if (it) items.push(it);
        } catch (e) {
          // Sem papel no projeto (403/404): registra e segue; os demais cofres continuam.
          if (e instanceof GitLabApiError && ['GITLAB_FORBIDDEN', 'GITLAB_NOT_FOUND'].includes(e.code))
            inaccessible.push({ projectPath: p.path_with_namespace, code: e.code });
          else throw e;
        }
        await progress({ phase: 'vaults', done: ++done, total: projects.length });
      });
      return { items: sortItems(items), inaccessible, projects: projects.length };
    });

    const summary = summarize(out.items, out.projects, out.inaccessible);
    const { byState } = summary;
    await prisma.adminScan.update({
      where: { id: scanId },
      data: {
        status: 'DONE',
        items: out.items as unknown as Prisma.InputJsonArray,
        summary: summary as unknown as Prisma.InputJsonObject,
        progress: { phase: 'done' },
        finishedAt: new Date(),
      },
    });
    await recordAuditSafe({
      action: 'VAULT_SCANNED',
      result: 'SUCCESS',
      actor: ctx.actor,
      meta: ctx.meta,
      metadata: { scanId, projects: summary.projects, actionable: summary.actionable, byState },
    });
  } catch (e) {
    const code = (e as { code?: string }).code ?? 'INTERNAL';
    await prisma.adminScan
      .update({ where: { id: scanId }, data: { status: 'FAILED', error: code, finishedAt: new Date() } })
      .catch(() => undefined);
    await recordAuditSafe({
      action: 'VAULT_SCANNED',
      result: 'FAILURE',
      actor: ctx.actor,
      meta: ctx.meta,
      errorCode: code,
      metadata: { scanId },
    });
    throw e;
  }
}

// ── execução ────────────────────────────────────────────────────────────────────────────────────────────────────
export type VaultItemStatus = 'DONE' | 'PARTIAL' | 'SKIPPED' | 'FAILED';
export interface VaultResult {
  done: number;
  partial: number;
  skipped: number;
  failed: number;
  results: { key: string; projectPath: string; status: VaultItemStatus; code?: string }[];
}

const sameIds = (a: number[], b: number[]) => a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);

/** Cofres em aplicação neste processo (a instância é única; a reavaliação cobre o resto). */
const inFlight = new Set<number>();

async function writeVar(c: GitLabClient, groupId: number, key: string, value: string, secret: boolean) {
  const existing = await c.getGroupVariable(groupId, key);
  // Preserva atributos existentes; só um segredo novo nasce mascarado. `protected` nunca é ligado em silêncio.
  const attrs = {
    key,
    value,
    masked: existing ? existing.masked : secret,
    protected: existing ? existing.protected : false,
    environmentScope: '*',
  };
  if (existing) await c.updateGroupVariable(groupId, attrs);
  else await c.createGroupVariable(groupId, attrs);
}

async function applyItem(
  c: GitLabClient,
  item: VaultItem,
  fresh: VaultItem,
  audit: (action: string, result: 'SUCCESS' | 'FAILURE' | 'PARTIAL', errorCode: string | null, md: Prisma.InputJsonObject) => Promise<void>,
): Promise<{ status: VaultItemStatus; code?: string }> {
  const plan = fresh.plan!;
  const group = fresh.targetGroup!;
  const revokeIds = revokeIdsOf(plan);
  const base = {
    projectId: item.projectId,
    projectPath: item.projectPath,
    group: group.fullPath,
    forced: Boolean(fresh.forced),
    ...(fresh.action === 'REPLACE_ALL' && { replaceAll: true }),
    ...(fresh.targetSource === 'MANUAL' && { manualTarget: true }),
  };
  const pidVar = plan.vars.find((v) => v.key === pidVarName(item.env));

  // 1) PID_: não é segredo e é idempotente. Se falhar, nada mudou ainda.
  if (pidVar) {
    try {
      await writeVar(c, group.id, pidVar.key, String(item.projectId), false);
    } catch (e) {
      const code = e instanceof GitLabApiError ? e.code : 'INTERNAL';
      await audit('VAULT_VARIABLE_WRITTEN', 'FAILURE', code, { ...base, variable: pidVar.key });
      return { status: 'FAILED', code };
    }
    await audit('VAULT_VARIABLE_WRITTEN', 'SUCCESS', null, { ...base, variable: pidVar.key });
  }
  if (fresh.action === 'WRITE_VARS') return { status: 'DONE' };

  // 2) token novo (o antigo continua valendo até o fim)
  let created;
  try {
    created = await c.createProjectAccessToken(item.projectId, {
      name: plan.tokenName,
      scopes: plan.scopes,
      accessLevel: plan.accessLevel,
      expiresAt: plan.expiresAt,
    });
  } catch (e) {
    const code = e instanceof GitLabApiError ? e.code : 'INTERNAL';
    await audit('VAULT_TOKEN_CREATED', 'FAILURE', code, base);
    return { status: 'FAILED', code };
  }
  await audit('VAULT_TOKEN_CREATED', 'SUCCESS', null, {
    ...base,
    tokenId: created.id,
    name: created.name,
    scopes: created.scopes,
    expiresAt: created.expires_at ?? null,
  });

  // 3) grava DEVOPS_*. Se falhar, descobre se o GitLab chegou a aplicar (resposta perdida) antes de descartar o token novo.
  const devopsKey = tokenVarName(item.env);
  let written = false;
  try {
    await writeVar(c, group.id, devopsKey, created.token, true);
    written = true;
  } catch (e) {
    const code = e instanceof GitLabApiError ? e.code : 'INTERNAL';
    let appliedAnyway: boolean | null;
    try {
      const v = await c.getGroupVariable(group.id, devopsKey);
      appliedAnyway = v?.value === created.token ? true : v?.value ? false : null;
    } catch {
      appliedAnyway = null;
    }
    if (appliedAnyway === true) written = true;
    else if (appliedAnyway === false) {
      // Nada foi gravado: descarta o token novo. O antigo segue valendo; as esteiras não foram afetadas.
      const revoked = await c.revokeProjectAccessToken(item.projectId, created.id).then(
        () => true,
        () => false,
      );
      await audit('VAULT_VARIABLE_WRITTEN', 'FAILURE', code, { ...base, variable: devopsKey, newTokenRevoked: revoked });
      return { status: 'FAILED', code };
    } else {
      // Estado desconhecido: NÃO revoga nada. O token novo fica ativo para conferência manual.
      await audit('VAULT_VARIABLE_WRITTEN', 'FAILURE', 'NEEDS_ATTENTION', { ...base, variable: devopsKey, newTokenId: created.id });
      return { status: 'FAILED', code: 'NEEDS_ATTENTION' };
    }
  }
  if (written) await audit('VAULT_VARIABLE_WRITTEN', 'SUCCESS', null, { ...base, variable: devopsKey, tokenId: created.id });

  // 4) valida: o valor lido de volta tem que ser o token novo, e o token tem que funcionar.
  try {
    const v = await c.getGroupVariable(group.id, devopsKey);
    const self = await new GitLabClient(created.token).getCurrentToken();
    if (self.id !== created.id || (v?.value && v.value !== created.token)) throw new Error('mismatch');
  } catch {
    await audit('VAULT_TOKEN_ROTATED', 'PARTIAL', 'VERIFY_FAILED', { ...base, newTokenId: created.id, oldTokenIds: revokeIds });
    return { status: 'PARTIAL', code: 'VERIFY_FAILED' };
  }

  // 5) só agora revoga o(s) antigo(s). Um que falhe não impede os demais.
  const notRevoked: { tokenId: number; error: string }[] = [];
  for (const id of revokeIds) {
    try {
      await c.revokeProjectAccessToken(item.projectId, id);
    } catch (e) {
      notRevoked.push({ tokenId: id, error: e instanceof GitLabApiError ? e.code : 'INTERNAL' });
    }
  }
  if (notRevoked.length > 0) {
    await audit('VAULT_TOKEN_ROTATED', 'PARTIAL', 'OLD_NOT_REVOKED', {
      ...base,
      newTokenId: created.id,
      oldTokenIds: revokeIds,
      notRevoked,
    });
    return { status: 'PARTIAL', code: 'OLD_NOT_REVOKED' };
  }
  await audit('VAULT_TOKEN_ROTATED', 'SUCCESS', null, { ...base, newTokenId: created.id, oldTokenIds: revokeIds });
  return { status: 'DONE' };
}

/**
 * Aplica o plano dos cofres escolhidos. Só age sobre itens da varredura e cada um é REINSPECIONADO no GitLab antes:
 * se a ação mudou desde o dry-run, é ignorado. Sequencial (um cofre por vez). Nunca grava o valor do token em log/auditoria.
 */
export async function executeVault(ctx: Ctx, i: { scanId: string; keys: string[]; reason: string; auto?: boolean }): Promise<VaultResult> {
  const scan = await getScan(i.scanId, ctx.actor.id, 'VAULT');
  if (!scan) throw new ActionError('SCAN_NOT_FOUND');
  if (scan.status !== 'DONE') throw new ActionError('SCAN_NOT_READY');

  const keys = [...new Set(i.keys)];
  if (keys.length === 0) throw new ActionError('ITEMS_NOT_IN_SCAN');
  if (keys.length > MAX_VAULT_ITEMS_PER_EXECUTION) throw new ActionError('TOO_MANY_ITEMS');
  const byKey = new Map((scan.items as unknown as VaultItem[]).map((it) => [it.key, it]));
  const items = keys.map((k) => byKey.get(k));
  if (items.some((it) => !it || !it.action || it.blockedReason)) throw new ActionError('ITEMS_NOT_IN_SCAN');
  // A idade conta por item: um cofre renovado agora há pouco pode ser aplicado mesmo numa varredura antiga.
  const scanAt = (scan.finishedAt ?? scan.createdAt).getTime();
  if (items.some((it) => Date.now() - (Date.parse(it!.checkedAt ?? '') || scanAt) > SCAN_MAX_AGE_MS)) throw new ActionError('SCAN_STALE');
  const { force, ...config } = scan.params as unknown as VaultConfig & { force?: boolean };

  const results: VaultResult['results'] = [];
  try {
    await withGitLab(ctx, 'VAULT_TOKENS', async (c) => {
      const groups = targetResolver(await getVaultTargets());
      for (const it of items as VaultItem[]) {
        const push = (status: VaultItemStatus, code?: string) =>
          void results.push({ key: it.key, projectPath: it.projectPath, status, code });
        if (inFlight.has(it.projectId)) {
          push('SKIPPED', 'IN_PROGRESS');
          continue;
        }
        inFlight.add(it.projectId);
        try {
          const fresh = await inspectProject(
            c,
            { id: it.projectId, path_with_namespace: it.projectPath },
            config,
            groups,
            new Date(),
            force,
          );
          if (
            !fresh?.action ||
            fresh.blockedReason ||
            fresh.action !== it.action ||
            fresh.targetGroup?.id !== it.targetGroup?.id ||
            !sameIds(revokeIdsOf(fresh.plan), revokeIdsOf(it.plan))
          ) {
            push('SKIPPED', 'CHANGED');
            continue;
          }
          const audit = (
            action: string,
            result: 'SUCCESS' | 'FAILURE' | 'PARTIAL',
            errorCode: string | null,
            metadata: Prisma.InputJsonObject,
          ) =>
            recordAuditSafe({
              action,
              result,
              actor: ctx.actor,
              meta: ctx.meta,
              reason: i.reason,
              errorCode,
              target: { type: 'gitlab_project', id: it.projectId, label: it.projectPath },
              metadata: { scanId: scan.id, ...(i.auto && { auto: true }), ...metadata },
            });
          const r = await applyItem(c, it, fresh, audit);
          push(r.status, r.code);
        } catch (e) {
          // 401 do PAT do operador interrompe tudo (withGitLab marca o token); o resto vira erro do item.
          if (e instanceof GitLabApiError && e.code === 'GITLAB_TOKEN_INVALID') throw e;
          push('FAILED', e instanceof GitLabApiError ? e.code : 'INTERNAL');
        } finally {
          inFlight.delete(it.projectId);
        }
      }
      // Guarda na varredura o estado de depois da execução: quem voltar à tela já vê a lista atualizada.
      const touched = results.filter((r) => r.status !== 'SKIPPED' || r.code === 'CHANGED').map((r) => r.key);
      await refreshItemsWith(c, scan.id, touched, { keepForce: false }).catch((e) =>
        logger.warn({ scanId: scan.id, err: e instanceof Error ? e.message : 'unknown' }, 'cofre: falha ao atualizar a varredura'),
      );
    });
  } finally {
    const n = (s: VaultItemStatus) => results.filter((r) => r.status === s).length;
    await recordAuditSafe({
      action: 'VAULT_EXECUTED',
      result: n('FAILED') || n('PARTIAL') ? 'PARTIAL' : 'SUCCESS',
      actor: ctx.actor,
      meta: ctx.meta,
      reason: i.reason,
      metadata: {
        scanId: scan.id,
        requested: items.length,
        done: n('DONE'),
        partial: n('PARTIAL'),
        skipped: n('SKIPPED'),
        failed: n('FAILED'),
      },
    });
  }
  const n = (s: VaultItemStatus) => results.filter((r) => r.status === s).length;
  return { done: n('DONE'), partial: n('PARTIAL'), skipped: n('SKIPPED'), failed: n('FAILED'), results };
}

// ── renovação de itens (reinspeciona sem refazer a varredura inteira) ───────────────────────────────────────────────
/**
 * Reinspeciona os cofres indicados e grava o resultado na varredura (com `checkedAt`). O item que deixou de ser cofre
 * (projeto movido) sai da lista; o que ficou inacessível vai para `inaccessible`. Bloqueia a linha da varredura durante a
 * gravação para que duas renovações simultâneas não se sobrescrevam.
 */
async function refreshItemsWith(
  c: GitLabClient,
  scanId: string,
  keys: string[],
  opts: { keepForce?: boolean } = { keepForce: true },
): Promise<VaultItem[]> {
  if (keys.length === 0) return [];
  const scan = await prisma.adminScan.findUniqueOrThrow({ where: { id: scanId } });
  const { force: scanForce, ...config } = scan.params as unknown as VaultConfig & { force?: boolean };
  const byKey = new Map(((scan.items ?? []) as unknown as VaultItem[]).map((it) => [it.key, it]));
  const targets = targetResolver(await getVaultTargets());
  // Depois de aplicar, a renovação forçada já cumpriu seu papel: o cofre volta a mostrar o estado real.
  const force = Boolean(scanForce && opts.keepForce);
  const fresh = new Map<string, VaultItem | null>();
  const lost: VaultSummary['inaccessible'] = [];
  for (const k of keys) {
    const old = byKey.get(k);
    if (!old) continue;
    try {
      fresh.set(k, await inspectProject(c, { id: old.projectId, path_with_namespace: old.projectPath }, config, targets, new Date(), force));
    } catch (e) {
      if (e instanceof GitLabApiError && ['GITLAB_FORBIDDEN', 'GITLAB_NOT_FOUND'].includes(e.code)) {
        fresh.set(k, null);
        lost.push({ projectPath: old.projectPath, code: e.code });
      } else throw e;
    }
  }

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM admin_scan WHERE id = ${scanId}::uuid FOR UPDATE`;
    const cur = await tx.adminScan.findUniqueOrThrow({ where: { id: scanId } });
    const prev = (cur.summary ?? {}) as unknown as Partial<VaultSummary>;
    const items: VaultItem[] = [];
    for (const it of (cur.items ?? []) as unknown as VaultItem[]) {
      if (!fresh.has(it.key)) items.push(it);
      else if (fresh.get(it.key)) items.push(fresh.get(it.key)!);
    }
    const lostPaths = new Set(lost.map((l) => l.projectPath));
    const freshPaths = new Set([...fresh.values()].filter(Boolean).map((i) => i!.projectPath));
    const inaccessible = [...(prev.inaccessible ?? []).filter((p) => !lostPaths.has(p.projectPath) && !freshPaths.has(p.projectPath)), ...lost];
    const summary = summarize(sortItems(items), prev.projects ?? items.length, inaccessible);
    await tx.adminScan.update({
      where: { id: scanId },
      data: { items: items as unknown as Prisma.InputJsonArray, summary: summary as unknown as Prisma.InputJsonObject },
    });
    return [...fresh.values()].filter((i): i is VaultItem => i !== null);
  });
}

async function ownDoneScan(ctx: Ctx, scanId: string) {
  const scan = await getScan(scanId, ctx.actor.id, 'VAULT');
  if (!scan) throw new ActionError('SCAN_NOT_FOUND');
  if (scan.status !== 'DONE') throw new ActionError('SCAN_NOT_READY');
  return scan;
}

/** Renova (somente leitura no GitLab) os itens escolhidos de uma varredura do próprio operador. */
export async function refreshVaultItems(ctx: Ctx, i: { scanId: string; keys: string[] }): Promise<{ refreshed: number }> {
  const scan = await ownDoneScan(ctx, i.scanId);
  const known = new Set(((scan.items ?? []) as unknown as VaultItem[]).map((it) => it.key));
  const keys = [...new Set(i.keys)];
  if (keys.length === 0 || keys.some((k) => !known.has(k))) throw new ActionError('ITEMS_NOT_IN_SCAN');
  if (keys.length > MAX_VAULT_ITEMS_PER_EXECUTION) throw new ActionError('TOO_MANY_ITEMS');
  const out = await withGitLab(ctx, 'VAULT_TOKENS', (c) => refreshItemsWith(c, scan.id, keys));
  await recordAuditSafe({
    action: 'VAULT_REFRESHED',
    result: 'SUCCESS',
    actor: ctx.actor,
    meta: ctx.meta,
    metadata: { scanId: scan.id, keys },
  });
  return { refreshed: out.length };
}

// ── indicação manual do grupo de destino ────────────────────────────────────────────────────────────────────────
/** Grupos em que o operador é Maintainer+ (papel exigido para gravar variáveis), buscando pelo nome/sigla. */
export async function searchVaultTargets(ctx: Ctx, q: string): Promise<{ id: number; fullPath: string; name: string }[]> {
  return withGitLab(ctx, 'VAULT_TOKENS', async (c) =>
    (await c.searchGroups(q.trim(), 40)).map((g) => ({ id: g.id, fullPath: g.full_path, name: g.name })),
  );
}

const appItemKeys = (scan: { items: unknown }, app: string) =>
  ((scan.items ?? []) as unknown as VaultItem[]).filter((it) => targetKey(it.app) === targetKey(app)).map((it) => it.key);

/**
 * Grava o grupo de destino de uma aplicação (todos os ambientes) e renova na varredura os cofres dessa aplicação.
 * O grupo é conferido no GitLab; a escolha é auditada e vale também para as próximas varreduras e a rotação automática.
 */
export async function setVaultTarget(
  ctx: Ctx,
  i: { scanId: string; app: string; groupId: number; reason?: string },
): Promise<{ fullPath: string; refreshed: number }> {
  const scan = await ownDoneScan(ctx, i.scanId);
  const keys = appItemKeys(scan, i.app);
  if (keys.length === 0) throw new ActionError('ITEMS_NOT_IN_SCAN');
  const k = targetKey(i.app);
  const before = (await getVaultTargets())[k] ?? null;
  return withGitLab(ctx, 'VAULT_TOKENS', async (c) => {
    const g = await c.findGroup(i.groupId);
    if (!g || g.id !== i.groupId) throw new ActionError('VAULT_TARGET_NOT_FOUND');
    const value: VaultTarget = { groupId: g.id, fullPath: g.full_path, setBy: ctx.actor.id, setAt: new Date().toISOString() };
    // Mescla atômica no JSON: duas indicações simultâneas (de aplicações diferentes) não se perdem.
    await prisma.$executeRaw`
      INSERT INTO app_setting (key, value, updated_at, updated_by)
      VALUES (${TARGETS_KEY}, jsonb_build_object(${k}::text, ${JSON.stringify(value)}::jsonb), now(), ${ctx.actor.id})
      ON CONFLICT (key) DO UPDATE SET value = app_setting.value || EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`;
    await recordAudit({
      action: 'VAULT_TARGET_SET',
      result: 'SUCCESS',
      actor: ctx.actor,
      meta: ctx.meta,
      reason: i.reason,
      target: { type: 'gitlab_group', id: g.id, label: g.full_path },
      metadata: { app: i.app, groupId: g.id, group: g.full_path, from: before ? before.fullPath : null, scanId: scan.id },
    });
    const refreshed = await refreshItemsWith(c, scan.id, keys);
    return { fullPath: g.full_path, refreshed: refreshed.length };
  });
}

/** Remove a indicação manual: a aplicação volta a depender do grupo raiz de mesmo nome. */
export async function clearVaultTarget(ctx: Ctx, i: { scanId: string; app: string; reason?: string }): Promise<{ refreshed: number }> {
  const scan = await ownDoneScan(ctx, i.scanId);
  const k = targetKey(i.app);
  const before = (await getVaultTargets())[k];
  if (!before) return { refreshed: 0 };
  await prisma.$executeRaw`
    UPDATE app_setting SET value = value - ${k}::text, updated_at = now(), updated_by = ${ctx.actor.id} WHERE key = ${TARGETS_KEY}`;
  await recordAudit({
    action: 'VAULT_TARGET_CLEARED',
    result: 'SUCCESS',
    actor: ctx.actor,
    meta: ctx.meta,
    reason: i.reason,
    target: { type: 'gitlab_group', id: before.groupId, label: before.fullPath },
    metadata: { app: i.app, groupId: before.groupId, group: before.fullPath, scanId: scan.id },
  });
  const keys = appItemKeys(scan, i.app);
  const refreshed = await withGitLab(ctx, 'VAULT_TOKENS', (c) => refreshItemsWith(c, scan.id, keys));
  return { refreshed: refreshed.length };
}

/** Última varredura de cofres do operador (para a tela abrir já com a lista). */
export async function latestVaultScan(actorUserId: string) {
  const last = await prisma.adminScan.findFirst({
    where: { actorUserId, kind: 'VAULT' },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
  return last ? getScan(last.id, actorUserId, 'VAULT') : null;
}
