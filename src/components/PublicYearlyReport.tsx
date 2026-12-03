import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { format, parseISO } from 'date-fns';
import { es } from 'date-fns/locale';
import { Calendar, CheckCircle2, Clock, Package } from 'lucide-react';
import { Client, Project, Task } from '../types';
import { getHourlyRateForYear } from '../utils/clientRates';

// Resumen anual para que el cliente confirme de una vez las tareas (horas e insumos) de un año.
// Link: /report/<slug>/<año>/anual?k=<token>. Usa el mismo token y la misma selección que el
// reporte mensual (las tareas quedan como confirmadas o "para reconsiderar").

const TYPE_LABEL: Record<string, string> = {
  incident: 'Incidente', request: 'Solicitud', problem: 'Problema', change: 'Cambio', insumos: 'Insumo',
};
const TYPE_CLASS: Record<string, string> = {
  incident: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
  problem: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  change: 'bg-violet-100 text-violet-800 dark:bg-violet-900 dark:text-violet-200',
  insumos: 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200',
  request: 'bg-cyan-100 text-cyan-800 dark:bg-cyan-900 dark:text-cyan-200',
};
const money = (n: number) => `$${n.toLocaleString('es-UY', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const hrs = (n: number) => `${n.toLocaleString('es-UY', { maximumFractionDigits: 1 })} h`;
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function PublicYearlyReport() {
  const { clientSlug, year } = useParams<{ clientSlug: string; year: string }>();
  const [searchParams] = useSearchParams();
  const reportKey = searchParams.get('k');
  // ?p=id1,id2: el link es solo de esos proyectos (el servidor filtra lo que se ve y lo que se confirma)
  const projectFilter = searchParams.get('p') || '';
  const kq = (() => {
    const q = new URLSearchParams();
    if (reportKey) q.set('k', reportKey);
    if (projectFilter) q.set('p', projectFilter);
    const str = q.toString();
    return str ? `?${str}` : '';
  })();
  const apiUrl = import.meta.env.MODE === 'production' ? '' : (import.meta.env.VITE_API_URL || 'http://localhost:3000');

  const [client, setClient] = useState<Client | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [company, setCompany] = useState<{ company_name: string; logo_url: string | null } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState<{ excluded: number } | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!clientSlug || !year) return;
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(`${apiUrl}/api/public/client-report/${clientSlug}/${year}/all${kq}`);
        if (!res.ok) { setError(res.status === 404 ? 'not_found' : res.status === 403 ? 'expired' : 'server_error'); return; }
        const data = await res.json();
        setClient(data.client);
        setTasks(data.tasks);
        setProjects(data.projects);
        // Opt-out, como el mensual: todo empieza confirmado salvo lo que el cliente ya había excluido
        setSelected(new Set((data.tasks as Task[]).filter(t => !t.clientExcluded).map(t => t.id)));
        try {
          const s = await fetch(`${apiUrl}/api/public/company-settings`);
          if (s.ok) setCompany(await s.json());
        } catch { /* la marca es opcional */ }
      } catch {
        setError('server_error');
      } finally {
        setLoading(false);
      }
    })();
  }, [clientSlug, year, kq, apiUrl]);

  const rate = client ? getHourlyRateForYear(client, parseInt(year || '0', 10)) : 0;
  const projectName = (id: string) => projects.find(p => p.id === id)?.name ?? '';
  const filteredProjectNames = projectFilter
    ? projectFilter.split(',').map(projectName).filter(Boolean)
    : [];

  // Meses con tareas, de enero a diciembre
  const months = useMemo(() => {
    const byMonth = new Map<number, Task[]>();
    for (const t of tasks) {
      const m = parseISO(t.date).getMonth();
      byMonth.set(m, [...(byMonth.get(m) ?? []), t]);
    }
    return [...byMonth.entries()].sort((a, b) => a[0] - b[0])
      .map(([m, list]) => ({ m, list: list.sort((a, b) => a.date.localeCompare(b.date)) }));
  }, [tasks]);

  const totals = (list: Task[], onlySelected: boolean) => list.reduce((acc, t) => {
    if (onlySelected && !selected.has(t.id)) return acc;
    if (t.type === 'insumos') acc.supplies += t.cost || 0;
    else acc.hours += t.hours || 0;
    return acc;
  }, { hours: 0, supplies: 0 });
  const all = totals(tasks, false);
  const confirmed = totals(tasks, true);
  const excludedCount = tasks.length - tasks.filter(t => selected.has(t.id)).length;

  const toggle = (id: string) => {
    setSelected(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
    setSubmitted(null);
  };
  const toggleMonth = (list: Task[], on: boolean) => {
    setSelected(prev => { const n = new Set(prev); for (const t of list) { if (on) n.add(t.id); else n.delete(t.id); } return n; });
    setSubmitted(null);
  };

  const submit = async () => {
    if (!clientSlug || !year) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await fetch(`${apiUrl}/api/public/client-report/${clientSlug}/${year}/all/selections${kq}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ selectedTaskIds: Array.from(selected) }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || 'error');
      }
      const r = await res.json();
      setSubmitted({ excluded: r.excludedCount ?? 0 });
    } catch (e) {
      setSubmitError(e instanceof Error && e.message !== 'error' ? e.message : 'No pudimos guardar tu confirmación. Probá de nuevo en unos minutos.');
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return <div className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-gray-900 text-gray-500">Cargando…</div>;
  }
  if (error || !client) {
    const msg = error === 'expired' ? 'Este link ya no es válido. Pedí el link actualizado.'
      : error === 'not_found' ? 'No encontramos este reporte.'
      : 'No pudimos cargar el reporte. Probá de nuevo en unos minutos.';
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-gray-900 px-4">
        <p className="text-gray-600 dark:text-gray-300 text-center">{msg}</p>
      </div>
    );
  }

  const canConfirm = client.taskSelectionEnabled;

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900 pb-28">
      <div className="max-w-4xl mx-auto px-4 py-8 space-y-6">
        {/* Encabezado */}
        <div className="bg-white dark:bg-gray-800 rounded-xl shadow-sm border border-gray-200 dark:border-gray-700 p-6">
          <div className="flex items-center gap-3 mb-4">
            {company?.logo_url
              ? <img src={company.logo_url} alt={company.company_name} className="h-8 w-auto" />
              : <span className="text-sm font-semibold text-cyan-700 dark:text-cyan-400">{company?.company_name || 'Cenas IT'}</span>}
          </div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Resumen anual {year}</h1>
          <p className="text-gray-600 dark:text-gray-300">
            {client.name}
            {filteredProjectNames.length > 0 && <span className="text-gray-500 dark:text-gray-400"> · {filteredProjectNames.length === 1 ? 'Proyecto' : 'Proyectos'}: {filteredProjectNames.join(', ')}</span>}
          </p>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mt-6">
            <Stat icon={<Clock className="w-4 h-4" />} label="Horas de servicio" value={hrs(all.hours)} />
            <Stat icon={<Calendar className="w-4 h-4" />} label="Valor de las horas" value={money(all.hours * rate)} sub={rate ? `${money(rate)} por hora` : undefined} />
            <Stat icon={<Package className="w-4 h-4" />} label="Insumos" value={money(all.supplies)} />
            <Stat icon={<CheckCircle2 className="w-4 h-4" />} label="Tareas" value={String(tasks.length)} sub={`${months.length} ${months.length === 1 ? 'mes' : 'meses'}`} />
          </div>
        </div>

        {canConfirm && (
          <div className="p-4 rounded-lg bg-cyan-50 dark:bg-cyan-900/20 border border-cyan-200 dark:border-cyan-800 text-sm text-cyan-900 dark:text-cyan-200 space-y-1">
            <p className="font-semibold">Te pedimos que confirmes las tareas de {year}{filteredProjectNames.length > 0 ? ` de ${filteredProjectNames.join(', ')}` : ''}.</p>
            <p>Todas aparecen marcadas. Si alguna no la reconocés o corresponde a otra cuenta, desmarcala: la revisamos antes de facturar. Al final, tocá <strong>Confirmar {year}</strong>.</p>
          </div>
        )}

        {tasks.length === 0 && (
          <div className="text-center text-gray-500 dark:text-gray-400 py-12">No hay tareas registradas en {year}.</div>
        )}

        {/* Meses */}
        {months.map(({ m, list }) => {
          const t = totals(list, false);
          const allOn = list.every(x => selected.has(x.id));
          return (
            <section key={m} className="bg-white dark:bg-gray-800 rounded-xl shadow-sm border border-gray-200 dark:border-gray-700">
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-gray-100 dark:border-gray-700">
                <h2 className="font-semibold text-gray-900 dark:text-white">
                  {capitalize(format(new Date(parseInt(year!, 10), m, 1), 'MMMM', { locale: es }))}
                  <span className="ml-2 text-sm font-normal text-gray-500 dark:text-gray-400">
                    {hrs(t.hours)}{t.supplies ? ` · insumos ${money(t.supplies)}` : ''} · {list.length} {list.length === 1 ? 'tarea' : 'tareas'}
                  </span>
                </h2>
                {canConfirm && (
                  <button onClick={() => toggleMonth(list, !allOn)} className="text-xs text-cyan-700 dark:text-cyan-400 hover:underline">
                    {allOn ? 'Desmarcar el mes' : 'Marcar todo el mes'}
                  </button>
                )}
              </div>
              <ul className="divide-y divide-gray-100 dark:divide-gray-700">
                {list.map(task => {
                  const off = canConfirm && !selected.has(task.id);
                  const pn = projectName(task.projectId);
                  return (
                    <li key={task.id} className={`flex items-start gap-3 px-4 py-3 ${off ? 'opacity-60 bg-gray-50 dark:bg-gray-900/40' : ''}`}>
                      {canConfirm && (
                        <input type="checkbox" checked={selected.has(task.id)} onChange={() => toggle(task.id)}
                          aria-label="Confirmar tarea"
                          className="mt-1 w-4 h-4 rounded border-gray-300 dark:border-gray-600 text-cyan-600 focus:ring-cyan-500 flex-shrink-0" />
                      )}
                      <div className="flex-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
                          <span className="tabular-nums">{format(parseISO(task.date), 'dd/MM')}</span>
                          {pn && <span>· {pn}</span>}
                          <span className={`px-2 py-0.5 rounded-full font-medium ${TYPE_CLASS[task.type] ?? TYPE_CLASS.request}`}>{TYPE_LABEL[task.type] ?? 'Solicitud'}</span>
                          {off && <span className="px-2 py-0.5 rounded-full font-medium bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200">Para reconsiderar</span>}
                        </div>
                        <p className="text-sm text-gray-800 dark:text-gray-200 mt-1 break-words">{task.description}</p>
                        {task.type === 'insumos' && task.vendor && <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">Proveedor: {task.vendor}</p>}
                      </div>
                      <div className="text-right flex-shrink-0">
                        {task.type === 'insumos'
                          ? <p className="text-sm font-semibold text-gray-900 dark:text-white tabular-nums">{money(task.cost || 0)}</p>
                          : <>
                              <p className="text-sm font-semibold text-gray-900 dark:text-white tabular-nums">{hrs(task.hours || 0)}</p>
                              {rate > 0 && <p className="text-xs text-gray-500 dark:text-gray-400 tabular-nums">{money((task.hours || 0) * rate)}</p>}
                            </>}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}

        <p className="text-xs text-gray-400 dark:text-gray-500 text-center max-w-lg mx-auto">
          Gobernanza TI y Monitoreo Proactivo operados por Cenas IT Solutions. Procesos alineados a estándar ISO/IEC 20000 para continuidad operativa y seguridad.
        </p>
      </div>

      {/* Barra de confirmación */}
      {canConfirm && tasks.length > 0 && (
        <div className="fixed bottom-0 inset-x-0 bg-white dark:bg-gray-800 border-t border-gray-200 dark:border-gray-700 shadow-lg"
          style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
          <div className="max-w-4xl mx-auto px-4 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="text-sm text-gray-700 dark:text-gray-300">
              <span className="font-semibold">Confirmadas:</span> {hrs(confirmed.hours)}
              {all.supplies > 0 && <> · insumos {money(confirmed.supplies)}</>}
              {excludedCount > 0 && <span className="text-amber-700 dark:text-amber-400"> · {excludedCount} para reconsiderar</span>}
              {submitted && (
                <p className="text-green-700 dark:text-green-400 mt-0.5">
                  ¡Gracias! Tu confirmación quedó guardada.
                  {submitted.excluded > 0 && ` ${submitted.excluded === 1 ? '1 tarea quedó' : `${submitted.excluded} tareas quedaron`} para reconsiderar.`}
                </p>
              )}
              {submitError && <p className="text-red-600 dark:text-red-400 mt-0.5">{submitError}</p>}
            </div>
            <button onClick={submit} disabled={submitting}
              className="px-4 py-2 bg-cyan-600 hover:bg-cyan-700 disabled:opacity-60 text-white text-sm font-medium rounded-lg">
              {submitting ? 'Guardando…' : `Confirmar ${year}`}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function Stat({ icon, label, value, sub }: { icon: ReactNode; label: string; value: string; sub?: string }) {
  return (
    <div className="min-w-0">
      <p className="flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400">{icon}{label}</p>
      <p className="text-lg font-bold text-gray-900 dark:text-white tabular-nums">{value}</p>
      {sub && <p className="text-xs text-gray-400 dark:text-gray-500">{sub}</p>}
    </div>
  );
}
