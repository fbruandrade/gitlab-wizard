'use client';
import { Search } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { toast } from 'sonner';
import { clearVaultTargetAction, searchVaultTargetsAction, setVaultTargetAction } from '@/app/(app)/admin/vault/actions';
import { useSensitiveAction } from '@/components/auth/reauth-provider';
import { Field } from '@/components/common/field';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { reasonSchema } from '@/lib/schemas';
import { targetSearchHint } from '@/lib/vault-rules';

type Group = { id: number; fullPath: string; name: string };

/**
 * Indica (ou remove) o grupo de destino de uma aplicação cujo grupo raiz de mesmo nome não existe. A busca lista só grupos
 * em que o operador é Maintainer+ (papel exigido para gravar as variáveis). A escolha vale para todos os ambientes.
 */
export function VaultTargetDialog({ scanId, app, manual }: { scanId: string; app: string; manual: string | null }) {
  const router = useRouter();
  const run = useSensitiveAction();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState(() => targetSearchHint(app));
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function search(term = q) {
    if (term.trim().length < 2) return setError('Digite ao menos 2 caracteres.');
    setBusy(true);
    setError(null);
    const res = await searchVaultTargetsAction({ q: term });
    setBusy(false);
    if (!res.ok) return setError(res.message);
    setGroups(res.data);
    setPicked(res.data.length === 1 ? res.data[0]!.id : null);
  }

  async function submit(kind: 'set' | 'clear') {
    const parsed = reasonSchema.safeParse(reason);
    if (!parsed.success) return setError(parsed.error.issues[0]!.message);
    if (kind === 'set' && picked === null) return setError('Escolha um grupo.');
    setBusy(true);
    setError(null);
    const res = await run(() =>
      kind === 'set'
        ? setVaultTargetAction({ scanId, app, groupId: picked!, reason: parsed.data })
        : clearVaultTargetAction({ scanId, app, reason: parsed.data }),
    );
    setBusy(false);
    if (!res.ok) return setError(res.message);
    setOpen(false);
    toast.success(kind === 'set' ? `Destino de ${app} indicado.` : `Indicação de ${app} removida.`);
    router.refresh();
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        setError(null);
        if (o && groups === null && !manual) void search();
      }}
    >
      <DialogTrigger
        render={<Button size="xs" variant={manual ? 'ghost' : 'outline'} data-testid="vault-target-open" data-app={app} />}
      >
        {manual ? 'Alterar' : 'Indicar destino'}
      </DialogTrigger>
      <DialogContent data-testid="vault-target-dialog">
        <DialogHeader>
          <DialogTitle>Grupo de destino de {app}</DialogTitle>
          <DialogDescription>
            Onde gravar <code>PID_&lt;AMB&gt;</code> e <code>DEVOPS_&lt;AMB&gt;</code> desta aplicação, em todos os ambientes. A escolha fica
            registrada e vale para as próximas varreduras e para a rotação automática.
          </DialogDescription>
        </DialogHeader>
        {manual && (
          <p className="text-sm">
            Indicado hoje: <code>/{manual}</code>
          </p>
        )}
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void search();
          }}
        >
          <Input
            aria-label="Buscar grupo pela sigla"
            placeholder="Sigla ou nome do grupo"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            autoComplete="off"
            data-testid="vault-target-q"
          />
          <Button type="submit" variant="outline" disabled={busy}>
            <Search aria-hidden="true" /> Buscar
          </Button>
        </form>
        {groups !== null &&
          (groups.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="vault-target-none">
              Nenhum grupo encontrado em que você seja Maintainer ou Owner.
            </p>
          ) : (
            <fieldset className="max-h-52 space-y-1 overflow-auto" data-testid="vault-target-results">
              <legend className="sr-only">Grupos encontrados</legend>
              {groups.map((g) => (
                <label key={g.id} className="flex items-center gap-2 rounded px-1 py-0.5 text-sm hover:bg-muted">
                  <input type="radio" name="vault-target" checked={picked === g.id} onChange={() => setPicked(g.id)} />
                  <code>/{g.fullPath}</code>
                </label>
              ))}
              {groups.length === 20 && <p className="text-xs text-muted-foreground">Mostrando os 20 primeiros; refine a busca.</p>}
            </fieldset>
          ))}
        <Field id="vt-target-reason" label="Motivo / nº do chamado *" hint="Mínimo de 10 caracteres. Fica na auditoria.">
          <Input id="vt-target-reason" value={reason} onChange={(e) => setReason(e.target.value)} autoComplete="off" />
        </Field>
        {error && (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          {manual && (
            <Button variant="destructive" disabled={busy || reason.trim().length < 10} onClick={() => void submit('clear')}>
              Remover indicação
            </Button>
          )}
          <Button
            disabled={busy || picked === null || reason.trim().length < 10}
            onClick={() => void submit('set')}
            data-testid="vault-target-save"
          >
            {busy ? 'Salvando…' : 'Usar este grupo'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
