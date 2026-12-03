import type { Client } from '../types';

/** Link del reporte mensual público. Lleva el token del cliente: el slug solo no alcanza. */
export function clientReportUrl(client: Pick<Client, 'slug' | 'reportToken'>, year: number, month: number): string {
  const base = `${window.location.origin}/report/${client.slug}/${year}/${month}`;
  return client.reportToken ? `${base}?k=${encodeURIComponent(client.reportToken)}` : base;
}

/** Link del resumen anual: el cliente confirma de una vez las tareas e insumos de todo el año.
 *  Con projectIds, solo las tareas de esos proyectos (se ven y se confirman solo esas). */
export function clientYearReportUrl(client: Pick<Client, 'slug' | 'reportToken'>, year: number, projectIds: string[] = []): string {
  const params = new URLSearchParams();
  if (client.reportToken) params.set('k', client.reportToken);
  if (projectIds.length) params.set('p', projectIds.join(','));
  const qs = params.toString();
  return `${window.location.origin}/report/${client.slug}/${year}/anual${qs ? `?${qs}` : ''}`;
}
