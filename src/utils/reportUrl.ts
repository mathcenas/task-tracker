import type { Client } from '../types';

/** Link del reporte mensual público. Lleva el token del cliente: el slug solo no alcanza. */
export function clientReportUrl(client: Pick<Client, 'slug' | 'reportToken'>, year: number, month: number): string {
  const base = `${window.location.origin}/report/${client.slug}/${year}/${month}`;
  return client.reportToken ? `${base}?k=${encodeURIComponent(client.reportToken)}` : base;
}

/** Link del resumen anual: el cliente confirma de una vez las tareas e insumos de todo el año. */
export function clientYearReportUrl(client: Pick<Client, 'slug' | 'reportToken'>, year: number): string {
  const base = `${window.location.origin}/report/${client.slug}/${year}/anual`;
  return client.reportToken ? `${base}?k=${encodeURIComponent(client.reportToken)}` : base;
}
