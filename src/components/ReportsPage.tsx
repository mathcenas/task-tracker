import React, { useState, useMemo } from 'react';
import { clientReportUrl, clientYearReportUrl } from '../utils/reportUrl';
import { useApp } from '../context/AppContext';
import {
  format, startOfMonth, endOfMonth, subMonths, addMonths,
  isWithinInterval, parseISO
} from 'date-fns';
import {
  Download, FileText, ChevronLeft, ChevronRight, BarChart3,
  Users, Folders, Globe, CalendarDays, Clock, CheckCircle2, Package, FileCode, Upload
} from 'lucide-react';
import { PDFExporter } from '../utils/pdfExport';
import { generateMarkdownReport, downloadMarkdown } from '../utils/markdownExport';
import { apiService } from '../services/api';
import { MarkdownImportModal } from './MarkdownImportModal';
import { getHourlyRateForYear } from '../utils/clientRates';
import { saveBillingReportSnapshot } from '../utils/billingReports';

type ExportMode = 'monthly' | 'multimonth' | 'project';

export function ReportsPage() {
  const { clients, projects, tasks, getClientTasks, getProject } = useApp();

  const [selectedClientId, setSelectedClientId] = useState<string>('');
  // Empty array = all projects. Non-empty = only these project ids.
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([]);
  const [selectedYear, setSelectedYear] = useState<string>('all');
  const [exportMode, setExportMode] = useState<ExportMode>('monthly');

  // Monthly mode
  const [selectedMonth, setSelectedMonth] = useState(new Date());

  // Multi-month mode
  const [startMonth, setStartMonth] = useState(subMonths(new Date(), 2));
  const [endMonth, setEndMonth] = useState(new Date());

  const [isExporting, setIsExporting] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);

  const activeClients = useMemo(() => clients.filter(c => !c.archived), [clients]);
  const selectedClient = useMemo(() => activeClients.find(c => c.id === selectedClientId), [activeClients, selectedClientId]);
  const clientProjects = useMemo(() =>
    selectedClientId ? projects.filter(p => p.clientId === selectedClientId) : [],
    [projects, selectedClientId]
  );

  const toggleProjectId = (id: string) => {
    setSelectedProjectIds(prev => prev.includes(id) ? prev.filter(p => p !== id) : [...prev, id]);
  };

  const projectFilterLabel = useMemo(() => {
    if (selectedProjectIds.length === 0) return 'All Projects';
    const names = selectedProjectIds.map(id => getProject(id)?.name).filter(Boolean) as string[];
    if (names.length <= 3) return names.join(', ');
    return `${names.length} Projects`;
  }, [selectedProjectIds, getProject]);

  const projectFilterSlug = useMemo(() => {
    if (selectedProjectIds.length === 0) return 'all-projects';
    if (selectedProjectIds.length === 1) return (getProject(selectedProjectIds[0])?.name || 'project').toLowerCase().replace(/\s+/g, '-');
    return `${selectedProjectIds.length}-projects`;
  }, [selectedProjectIds, getProject]);

  const availableYears = useMemo(() => {
    if (!selectedClientId) return [];
    const clientTasks = getClientTasks(selectedClientId).filter(t => t.finished);
    const years = [...new Set(clientTasks.map(t => new Date(t.date).getFullYear()))].sort((a, b) => b - a);
    return years;
  }, [selectedClientId, getClientTasks]);

  // Preview stats for the current selection
  const previewStats = useMemo(() => {
    if (!selectedClientId) return null;
    const allTasks = getClientTasks(selectedClientId);

    let filtered: typeof allTasks = [];

    if (exportMode === 'monthly') {
      const s = startOfMonth(selectedMonth);
      const e = endOfMonth(selectedMonth);
      filtered = allTasks.filter(t => t.finished && isWithinInterval(parseISO(t.date + 'T00:00:00'), { start: s, end: e }));
    } else if (exportMode === 'multimonth') {
      const s = startOfMonth(startMonth);
      const e = endOfMonth(endMonth);
      filtered = allTasks.filter(t =>
        t.finished &&
        isWithinInterval(parseISO(t.date + 'T00:00:00'), { start: s, end: e }) &&
        (selectedProjectIds.length === 0 || selectedProjectIds.includes(t.projectId))
      );
    } else {
      filtered = allTasks.filter(t =>
        t.finished &&
        (selectedProjectIds.length === 0 || selectedProjectIds.includes(t.projectId)) &&
        (selectedYear === 'all' || new Date(t.date).getFullYear() === parseInt(selectedYear))
      );
    }

    const serviceTasks = filtered.filter(t => t.type !== 'insumos');
    const supplyTasks = filtered.filter(t => t.type === 'insumos');
    const hours = serviceTasks.reduce((s, t) => s + (t.hours || 0), 0);
    const revenue = serviceTasks.reduce((s, t) => {
      const rate = selectedClient ? getHourlyRateForYear(selectedClient, new Date(t.date).getFullYear()) : 0;
      return s + (t.hours || 0) * rate;
    }, 0);
    const suppliesCost = supplyTasks.reduce((s, t) => s + (t.cost || 0), 0);

    return {
      taskCount: filtered.length,
      serviceCount: serviceTasks.length,
      supplyCount: supplyTasks.length,
      incidentCount: serviceTasks.filter(t => t.type === 'incident').length,
      requestCount: serviceTasks.filter(t => t.type === 'request').length,
      problemCount: serviceTasks.filter(t => t.type === 'problem').length,
      changeCount: serviceTasks.filter(t => t.type === 'change').length,
      hours,
      revenue,
      suppliesCost,
    };
  }, [selectedClientId, selectedClient, exportMode, selectedMonth, startMonth, endMonth, selectedProjectIds, selectedYear, getClientTasks]);

  const handleExport = async () => {
    if (!selectedClient) return;
    setIsExporting(true);
    try {
      const allTasks = getClientTasks(selectedClient.id);
      const companySettings = await apiService.getCompanySettings();

      if (exportMode === 'monthly') {
        const s = startOfMonth(selectedMonth);
        const e = endOfMonth(selectedMonth);
        const exportTasks = allTasks.filter(t =>
          t.finished && isWithinInterval(parseISO(t.date + 'T00:00:00'), { start: s, end: e })
        );
        if (exportTasks.length === 0) { alert('No completed tasks for the selected period.'); return; }

        const pdf = new PDFExporter(companySettings);
        const hourlyRate = getHourlyRateForYear(selectedClient, selectedMonth.getFullYear());
        const reportNumber = `RPT-${format(selectedMonth, 'yyyyMM')}-${selectedClient.id.slice(-6)}`;
        pdf.setFooterContext(`${selectedClient.name} — ${format(selectedMonth, 'MMMM yyyy')}`);

        await pdf.addHeader('Monthly Report');
        pdf.addSection('Report Details', {
          'Report Number': reportNumber,
          'Client': selectedClient.name,
          'Period': format(selectedMonth, 'MMMM yyyy'),
          'Generated': format(new Date(), 'MMM dd, yyyy'),
          'Service Rate': `$${hourlyRate.toFixed(2)}/hour`
        });
        pdf.addClientReportSections(exportTasks, getProject, hourlyRate);
        pdf.addThankYouNote();
        pdf.save(`${selectedClient.name.toLowerCase().replace(/\s+/g, '-')}-monthly-${format(selectedMonth, 'yyyy-MM')}.pdf`);

        const monthlyTotal = exportTasks.reduce((sum, t) => sum + (t.type === 'insumos' ? (t.cost || 0) : (t.hours || 0) * hourlyRate), 0);
        saveBillingReportSnapshot({
          clientId: selectedClient.id,
          reportNumber,
          periodLabel: format(selectedMonth, 'MMMM yyyy'),
          periodStart: format(s, 'yyyy-MM-dd'),
          periodEnd: format(e, 'yyyy-MM-dd'),
          taskIds: exportTasks.map(t => t.id),
          totalAmount: monthlyTotal
        });

      } else if (exportMode === 'multimonth') {
        const s = startOfMonth(startMonth);
        const e = endOfMonth(endMonth);
        if (s > e) { alert('Start month must be before or equal to end month.'); return; }
        const exportTasks = allTasks.filter(t =>
          t.finished &&
          isWithinInterval(parseISO(t.date + 'T00:00:00'), { start: s, end: e }) &&
          (selectedProjectIds.length === 0 || selectedProjectIds.includes(t.projectId))
        );
        if (exportTasks.length === 0) { alert('No completed tasks in the selected range.'); return; }

        const pdf = new PDFExporter(companySettings);
        const uniqueYears = [...new Set(exportTasks.map(t => new Date(t.date).getFullYear()))].sort();
        const yearlyRatesUsed = uniqueYears.map(year => ({ year, rate: getHourlyRateForYear(selectedClient, year) }));
        const ratesDisplay = yearlyRatesUsed.length > 1
          ? yearlyRatesUsed.map(yr => `${yr.year}: $${yr.rate.toFixed(2)}/hour`).join(', ')
          : `$${yearlyRatesUsed[0]?.rate.toFixed(2)}/hour`;
        pdf.setFooterContext(`${selectedClient.name} — ${format(s, 'MMM yyyy')} – ${format(e, 'MMM yyyy')}`);

        await pdf.addHeader('Multi-Month Report');
        pdf.addSection('Report Details', {
          'Report Number': `RPT-${format(s, 'yyyyMM')}-${format(e, 'yyyyMM')}-${selectedClient.id.slice(-6)}`,
          'Client': selectedClient.name,
          ...(selectedProjectIds.length > 0 ? { 'Project': projectFilterLabel } : {}),
          'Period': `${format(s, 'MMM yyyy')} – ${format(e, 'MMM yyyy')}`,
          'Generated': format(new Date(), 'MMM dd, yyyy'),
          'Service Rate(s)': ratesDisplay
        });
        pdf.addClientReportSections(exportTasks, getProject, (t) => getHourlyRateForYear(selectedClient, parseISO(t.date).getFullYear()));
        pdf.addThankYouNote();
        const multiMonthProjectSuffix = selectedProjectIds.length > 0 ? `-${projectFilterSlug}` : '';
        pdf.save(`${selectedClient.name.toLowerCase().replace(/\s+/g, '-')}-report-${format(s, 'yyyy-MM')}-to-${format(e, 'yyyy-MM')}${multiMonthProjectSuffix}.pdf`);

        const multiMonthTotal = exportTasks.reduce((sum, t) => {
          if (t.type === 'insumos') return sum + (t.cost || 0);
          return sum + (t.hours || 0) * getHourlyRateForYear(selectedClient, parseISO(t.date).getFullYear());
        }, 0);
        saveBillingReportSnapshot({
          clientId: selectedClient.id,
          reportNumber: `RPT-${format(s, 'yyyyMM')}-${format(e, 'yyyyMM')}-${selectedClient.id.slice(-6)}`,
          periodLabel: `${format(s, 'MMM yyyy')} – ${format(e, 'MMM yyyy')}`,
          periodStart: format(s, 'yyyy-MM-dd'),
          periodEnd: format(e, 'yyyy-MM-dd'),
          taskIds: exportTasks.map(t => t.id),
          totalAmount: multiMonthTotal
        });

      } else {
        // project mode
        let exportTasks = allTasks.filter(t =>
          t.finished &&
          (selectedProjectIds.length === 0 || selectedProjectIds.includes(t.projectId)) &&
          (selectedYear === 'all' || new Date(t.date).getFullYear() === parseInt(selectedYear))
        );
        if (exportTasks.length === 0) { alert('No completed tasks found.'); return; }

        const sortedTasks = [...exportTasks].sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
        const projectName = projectFilterLabel;
        const periodLabel = selectedYear === 'all'
          ? `${format(new Date(sortedTasks[0].date), 'MMM d, yyyy')} – ${format(new Date(sortedTasks[sortedTasks.length - 1].date), 'MMM d, yyyy')}`
          : `${selectedYear}`;
        let hourlyRate: number | ((t: { date: string }) => number);
        let rateDisplay: string;
        if (selectedYear === 'all') {
          const uniqueYears = [...new Set(exportTasks.map(t => parseISO(t.date).getFullYear()))].sort();
          const yearlyRatesUsed = uniqueYears.map(year => ({ year, rate: getHourlyRateForYear(selectedClient, year) }));
          rateDisplay = yearlyRatesUsed.length > 1
            ? yearlyRatesUsed.map(yr => `${yr.year}: $${yr.rate.toFixed(2)}/hour`).join(', ')
            : `$${yearlyRatesUsed[0]?.rate.toFixed(2)}/hour`;
          hourlyRate = (t) => getHourlyRateForYear(selectedClient, parseISO(t.date).getFullYear());
        } else {
          const rate = getHourlyRateForYear(selectedClient, parseInt(selectedYear));
          rateDisplay = `$${rate.toFixed(2)}/hour`;
          hourlyRate = rate;
        }

        const pdf = new PDFExporter(companySettings);
        pdf.setFooterContext(`${selectedClient.name} — ${periodLabel}`);
        await pdf.addHeader('Project Report');
        pdf.addSection('Report Details', {
          'Report Number': `RPT-PROJECT-${selectedClient.id.slice(-6)}${selectedProjectIds.length === 1 ? '-' + selectedProjectIds[0].slice(-4) : ''}${selectedYear !== 'all' ? '-' + selectedYear : ''}`,
          'Client': selectedClient.name,
          'Project': projectName,
          'Year': selectedYear === 'all' ? 'All Years' : selectedYear,
          'Period': periodLabel,
          'Total Tasks': exportTasks.length.toString(),
          'Generated': format(new Date(), 'MMM dd, yyyy'),
          'Service Rate': rateDisplay
        });
        pdf.addClientReportSections(exportTasks, getProject, hourlyRate);
        pdf.addThankYouNote();
        const yearSlug = selectedYear === 'all' ? 'all-years' : selectedYear;
        pdf.save(`${selectedClient.name.toLowerCase().replace(/\s+/g, '-')}-${projectFilterSlug}-${yearSlug}.pdf`);

        const rateFor = (t: { date: string }) => typeof hourlyRate === 'function' ? hourlyRate(t) : hourlyRate;
        const projectTotal = exportTasks.reduce((sum, t) => sum + (t.type === 'insumos' ? (t.cost || 0) : (t.hours || 0) * rateFor(t)), 0);
        const periodStart = selectedYear === 'all' ? sortedTasks[0].date : `${selectedYear}-01-01`;
        const periodEnd = selectedYear === 'all' ? sortedTasks[sortedTasks.length - 1].date : `${selectedYear}-12-31`;
        saveBillingReportSnapshot({
          clientId: selectedClient.id,
          reportNumber: `RPT-PROJECT-${selectedClient.id.slice(-6)}${selectedProjectIds.length === 1 ? '-' + selectedProjectIds[0].slice(-4) : ''}${selectedYear !== 'all' ? '-' + selectedYear : ''}`,
          periodLabel: `${projectName} (${periodLabel})`,
          periodStart,
          periodEnd,
          taskIds: exportTasks.map(t => t.id),
          totalAmount: projectTotal
        });
      }
    } catch (err: any) {
      alert(`Failed to generate report: ${err.message || err}`);
    } finally {
      setIsExporting(false);
    }
  };

  const handleMarkdownExport = () => {
    if (!selectedClient) return;
    const allTasks = getClientTasks(selectedClient.id);

    let exportTasks: typeof allTasks = [];
    let period = '';
    let filename = '';
    let hourlyRate: number | ((t: { date: string }) => number) = selectedClient.hourlyRate;
    let rateLabel: string | undefined;

    if (exportMode === 'monthly') {
      const s = startOfMonth(selectedMonth);
      const e = endOfMonth(selectedMonth);
      exportTasks = allTasks.filter(t => t.finished && isWithinInterval(parseISO(t.date + 'T00:00:00'), { start: s, end: e }));
      period = format(selectedMonth, 'MMMM yyyy');
      hourlyRate = getHourlyRateForYear(selectedClient, selectedMonth.getFullYear());
      filename = `${selectedClient.name.toLowerCase().replace(/\s+/g, '-')}-monthly-${format(selectedMonth, 'yyyy-MM')}.md`;
    } else if (exportMode === 'multimonth') {
      const s = startOfMonth(startMonth);
      const e = endOfMonth(endMonth);
      exportTasks = allTasks.filter(t =>
        t.finished &&
        isWithinInterval(parseISO(t.date + 'T00:00:00'), { start: s, end: e }) &&
        (selectedProjectIds.length === 0 || selectedProjectIds.includes(t.projectId))
      );
      period = `${format(s, 'MMM yyyy')} – ${format(e, 'MMM yyyy')}${selectedProjectIds.length > 0 ? ` · ${projectFilterLabel}` : ''}`;
      const uniqueYears = [...new Set(exportTasks.map(t => parseISO(t.date).getFullYear()))].sort();
      const yearlyRatesUsed = uniqueYears.map(year => ({ year, rate: getHourlyRateForYear(selectedClient, year) }));
      rateLabel = yearlyRatesUsed.length > 1
        ? yearlyRatesUsed.map(yr => `${yr.year}: $${yr.rate.toFixed(2)}/hour`).join(', ')
        : `$${yearlyRatesUsed[0]?.rate.toFixed(2)}/hour`;
      hourlyRate = (t) => getHourlyRateForYear(selectedClient, parseISO(t.date).getFullYear());
      const multiMonthMdProjectSuffix = selectedProjectIds.length > 0 ? `-${projectFilterSlug}` : '';
      filename = `${selectedClient.name.toLowerCase().replace(/\s+/g, '-')}-report-${format(s, 'yyyy-MM')}-to-${format(e, 'yyyy-MM')}${multiMonthMdProjectSuffix}.md`;
    } else {
      exportTasks = allTasks.filter(t =>
        t.finished &&
        (selectedProjectIds.length === 0 || selectedProjectIds.includes(t.projectId)) &&
        (selectedYear === 'all' || new Date(t.date).getFullYear() === parseInt(selectedYear))
      );
      period = `${projectFilterLabel}${selectedYear !== 'all' ? ` · ${selectedYear}` : ' · All Years'}`;
      if (selectedYear === 'all') {
        const uniqueYears = [...new Set(exportTasks.map(t => parseISO(t.date).getFullYear()))].sort();
        const yearlyRatesUsed = uniqueYears.map(year => ({ year, rate: getHourlyRateForYear(selectedClient, year) }));
        rateLabel = yearlyRatesUsed.length > 1
          ? yearlyRatesUsed.map(yr => `${yr.year}: $${yr.rate.toFixed(2)}/hour`).join(', ')
          : `$${yearlyRatesUsed[0]?.rate.toFixed(2)}/hour`;
        hourlyRate = (t) => getHourlyRateForYear(selectedClient, parseISO(t.date).getFullYear());
      } else {
        hourlyRate = getHourlyRateForYear(selectedClient, parseInt(selectedYear));
      }
      filename = `${selectedClient.name.toLowerCase().replace(/\s+/g, '-')}-${projectFilterSlug}-${selectedYear === 'all' ? 'all-years' : selectedYear}.md`;
    }

    if (exportTasks.length === 0) { alert('No completed tasks found for this selection.'); return; }

    const md = generateMarkdownReport(exportTasks, {
      title: `${selectedClient.name} — ${exportMode === 'monthly' ? 'Monthly' : exportMode === 'multimonth' ? 'Multi-Month' : 'Project'} Report`,
      client: selectedClient,
      period,
      generatedAt: new Date(),
      hourlyRate,
      rateLabel,
    }, getProject);

    downloadMarkdown(md, filename);
  };

  const copyPublicUrl = () => {
    if (!selectedClient?.slug) { alert('Client has no slug.'); return; }
    const d = exportMode === 'monthly' ? selectedMonth : new Date();
    const url = clientReportUrl(selectedClient, d.getFullYear(), d.getMonth() + 1);
    navigator.clipboard.writeText(url);
    alert(`URL copied!\n\n${url}`);
  };

  // Link del resumen anual para que el cliente confirme horas e insumos del año (con los proyectos elegidos)
  const copyYearConfirmUrl = () => {
    if (!selectedClient?.slug) { alert('Client has no slug.'); return; }
    if (selectedYear === 'all') return;
    const url = clientYearReportUrl(selectedClient, parseInt(selectedYear, 10), selectedProjectIds);
    navigator.clipboard.writeText(url);
    const scope = selectedProjectIds.length ? ` (${projectFilterLabel})` : ' (todos los proyectos)';
    alert(`✅ Link anual ${selectedYear}${scope} copiado.${selectedClient.taskSelectionEnabled ? '' : '\n\nOjo: este cliente no tiene activada la selección de tareas: va a ver el resumen pero no va a poder confirmar. Activala en la ficha del cliente.'}\n\n${url}`);
  };

  const canExport = !!selectedClient && (previewStats?.taskCount ?? 0) > 0;

  const currentFilteredTasks = useMemo(() => {
    if (!selectedClientId) return [];
    const allTasks = getClientTasks(selectedClientId);
    if (exportMode === 'monthly') {
      const s = startOfMonth(selectedMonth);
      const e = endOfMonth(selectedMonth);
      return allTasks.filter(t => t.finished && isWithinInterval(parseISO(t.date + 'T00:00:00'), { start: s, end: e }));
    } else if (exportMode === 'multimonth') {
      const s = startOfMonth(startMonth);
      const e = endOfMonth(endMonth);
      return allTasks.filter(t =>
        t.finished &&
        isWithinInterval(parseISO(t.date + 'T00:00:00'), { start: s, end: e }) &&
        (selectedProjectIds.length === 0 || selectedProjectIds.includes(t.projectId))
      );
    } else {
      return allTasks.filter(t =>
        t.finished &&
        (selectedProjectIds.length === 0 || selectedProjectIds.includes(t.projectId)) &&
        (selectedYear === 'all' || new Date(t.date).getFullYear() === parseInt(selectedYear))
      );
    }
  }, [selectedClientId, exportMode, selectedMonth, startMonth, endMonth, selectedProjectIds, selectedYear, getClientTasks]);

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      {/* Header */}
      <div>
        <h1 className="text-2xl font-semibold text-gray-900 dark:text-white">Reports</h1>
        <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Generate and export client reports in one place</p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left: configuration panel */}
        <div className="lg:col-span-2 space-y-5">

          {/* Step 1: Client */}
          <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-5">
            <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300 uppercase tracking-wide mb-4 flex items-center gap-2">
              <Users className="w-4 h-4 text-blue-500" />
              1. Select Client
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {activeClients.map(c => {
                const taskCount = getClientTasks(c.id).filter(t => t.finished).length;
                return (
                  <button
                    key={c.id}
                    onClick={() => { setSelectedClientId(c.id); setSelectedProjectIds([]); setSelectedYear('all'); }}
                    className={`flex items-center justify-between p-3 rounded-lg border-2 text-left transition-all ${
                      selectedClientId === c.id
                        ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20'
                        : 'border-gray-200 dark:border-gray-700 hover:border-gray-300 dark:hover:border-gray-600'
                    }`}
                  >
                    <div>
                      <p className={`text-sm font-medium ${selectedClientId === c.id ? 'text-blue-700 dark:text-blue-300' : 'text-gray-900 dark:text-white'}`}>
                        {c.name}
                      </p>
                      <p className="text-xs text-gray-500 dark:text-gray-400">{taskCount} completed tasks</p>
                    </div>
                    {selectedClientId === c.id && (
                      <CheckCircle2 className="w-4 h-4 text-blue-500 flex-shrink-0" />
                    )}
                  </button>
                );
              })}
              {activeClients.length === 0 && (
                <p className="text-sm text-gray-400 col-span-2">No active clients.</p>
              )}
            </div>
          </div>

          {/* Step 2: Report type */}
          {selectedClientId && (
            <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-5">
              <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300 uppercase tracking-wide mb-4 flex items-center gap-2">
                <BarChart3 className="w-4 h-4 text-teal-500" />
                2. Report Type
              </h2>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {([
                  { mode: 'monthly' as ExportMode, icon: CalendarDays, label: 'Monthly', desc: 'Single month period' },
                  { mode: 'multimonth' as ExportMode, icon: BarChart3, label: 'Multi-Month', desc: 'Custom date range' },
                  { mode: 'project' as ExportMode, icon: Folders, label: 'By Project', desc: 'Per project, filter by year' },
                ] as const).map(({ mode, icon: Icon, label, desc }) => (
                  <button
                    key={mode}
                    onClick={() => setExportMode(mode)}
                    className={`flex flex-col items-start p-4 rounded-lg border-2 text-left transition-all ${
                      exportMode === mode
                        ? 'border-teal-500 bg-teal-50 dark:bg-teal-900/20'
                        : 'border-gray-200 dark:border-gray-700 hover:border-gray-300 dark:hover:border-gray-600'
                    }`}
                  >
                    <Icon className={`w-5 h-5 mb-2 ${exportMode === mode ? 'text-teal-600 dark:text-teal-400' : 'text-gray-400'}`} />
                    <p className={`text-sm font-semibold ${exportMode === mode ? 'text-teal-700 dark:text-teal-300' : 'text-gray-900 dark:text-white'}`}>
                      {label}
                    </p>
                    <p className="text-xs text-gray-500 dark:text-gray-400">{desc}</p>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Step 3: Period / project configuration */}
          {selectedClientId && (
            <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-5">
              <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300 uppercase tracking-wide mb-4 flex items-center gap-2">
                <FileText className="w-4 h-4 text-gray-400" />
                3. Configure Period
              </h2>

              {exportMode === 'monthly' && (
                <div className="flex items-center gap-4">
                  <button
                    onClick={() => setSelectedMonth(m => subMonths(m, 1))}
                    className="p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
                  >
                    <ChevronLeft className="w-5 h-5 text-gray-600 dark:text-gray-400" />
                  </button>
                  <div className="flex-1 text-center">
                    <p className="text-lg font-semibold text-gray-900 dark:text-white">
                      {format(selectedMonth, 'MMMM yyyy')}
                    </p>
                  </div>
                  <button
                    onClick={() => setSelectedMonth(m => addMonths(m, 1))}
                    className="p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
                  >
                    <ChevronRight className="w-5 h-5 text-gray-600 dark:text-gray-400" />
                  </button>
                </div>
              )}

              {exportMode === 'multimonth' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Start Month</label>
                    <input
                      type="month"
                      value={format(startMonth, 'yyyy-MM')}
                      onChange={e => setStartMonth(new Date(e.target.value + '-01'))}
                      className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm dark:bg-gray-700 dark:text-white focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">End Month</label>
                    <input
                      type="month"
                      value={format(endMonth, 'yyyy-MM')}
                      onChange={e => setEndMonth(new Date(e.target.value + '-01'))}
                      className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm dark:bg-gray-700 dark:text-white focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                    />
                  </div>
                  <div className="sm:col-span-2 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg px-3 py-2 text-sm text-blue-800 dark:text-blue-300">
                    {format(startMonth, 'MMM yyyy')} – {format(endMonth, 'MMM yyyy')}
                  </div>

                  <div className="sm:col-span-2">
                    <div className="flex items-center justify-between mb-2">
                      <label className="block text-sm font-medium text-gray-700 dark:text-gray-300">Projects</label>
                      {selectedProjectIds.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setSelectedProjectIds([])}
                          className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline"
                        >
                          Clear (use all)
                        </button>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {clientProjects.map(p => {
                        const selected = selectedProjectIds.includes(p.id);
                        return (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => toggleProjectId(p.id)}
                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border transition-colors ${
                              selected
                                ? 'border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-700 dark:bg-blue-900/20 dark:text-blue-400'
                                : 'border-gray-300 bg-white text-gray-600 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-300'
                            }`}
                          >
                            {selected && <CheckCircle2 className="w-3 h-3" />}
                            {p.name}
                          </button>
                        );
                      })}
                      {clientProjects.length === 0 && (
                        <p className="text-xs text-gray-400 dark:text-gray-500">No projects for this client.</p>
                      )}
                    </div>
                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
                      {selectedProjectIds.length === 0
                        ? 'Nothing selected — exporting all projects.'
                        : `${projectFilterLabel} selected.`}
                    </p>
                  </div>
                </div>
              )}

              {exportMode === 'project' && (
                <div className="space-y-4">
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <label className="block text-sm font-medium text-gray-700 dark:text-gray-300">Projects</label>
                      {selectedProjectIds.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setSelectedProjectIds([])}
                          className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline"
                        >
                          Clear (use all)
                        </button>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {clientProjects.map(p => {
                        const selected = selectedProjectIds.includes(p.id);
                        return (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => toggleProjectId(p.id)}
                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border transition-colors ${
                              selected
                                ? 'border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-700 dark:bg-blue-900/20 dark:text-blue-400'
                                : 'border-gray-300 bg-white text-gray-600 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-300'
                            }`}
                          >
                            {selected && <CheckCircle2 className="w-3 h-3" />}
                            {p.name}
                          </button>
                        );
                      })}
                      {clientProjects.length === 0 && (
                        <p className="text-xs text-gray-400 dark:text-gray-500">No projects for this client.</p>
                      )}
                    </div>
                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
                      {selectedProjectIds.length === 0
                        ? 'Nothing selected — exporting all projects.'
                        : `${projectFilterLabel} selected.`}
                    </p>
                  </div>
                  <div className="max-w-xs">
                    <div>
                      <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">Year</label>
                      <select
                        value={selectedYear}
                        onChange={e => setSelectedYear(e.target.value)}
                        className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm dark:bg-gray-700 dark:text-white focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                      >
                        <option value="all">All Years</option>
                        {availableYears.map(y => (
                          <option key={y} value={String(y)}>{y}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div className="bg-gray-50 dark:bg-gray-700/50 rounded-lg px-3 py-2 text-xs text-gray-500 dark:text-gray-400">
                    {selectedYear === 'all'
                      ? 'Exporting all completed tasks across entire history.'
                      : `Exporting completed tasks for ${selectedYear} only.`}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Right: preview + actions */}
        <div className="space-y-4">
          {/* Preview stats */}
          <div className={`bg-white dark:bg-gray-800 rounded-xl border p-5 ${
            selectedClient ? 'border-gray-200 dark:border-gray-700' : 'border-dashed border-gray-300 dark:border-gray-600'
          }`}>
            <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300 uppercase tracking-wide mb-4">Preview</h2>
            {!selectedClient ? (
              <div className="text-center py-6 text-gray-400 dark:text-gray-500">
                <Users className="w-8 h-8 mx-auto mb-2 opacity-50" />
                <p className="text-sm">Select a client to preview</p>
              </div>
            ) : previewStats && previewStats.taskCount === 0 ? (
              <div className="text-center py-6 text-gray-400 dark:text-gray-500">
                <FileText className="w-8 h-8 mx-auto mb-2 opacity-50" />
                <p className="text-sm">No tasks in this period</p>
              </div>
            ) : previewStats ? (
              <div className="space-y-3">
                <div className="text-center pb-3 border-b border-gray-100 dark:border-gray-700">
                  <p className="text-2xl font-bold text-gray-900 dark:text-white">{previewStats.taskCount}</p>
                  <p className="text-xs text-gray-500 dark:text-gray-400">total tasks</p>
                </div>
                <div className="grid grid-cols-2 gap-2 text-center">
                  <div className="bg-blue-50 dark:bg-blue-900/20 rounded-lg p-2">
                    <p className="text-sm font-bold text-blue-900 dark:text-blue-300">{previewStats.hours.toFixed(1)}h</p>
                    <p className="text-xs text-blue-600 dark:text-blue-400">hours</p>
                  </div>
                  <div className="bg-green-50 dark:bg-green-900/20 rounded-lg p-2">
                    <p className="text-sm font-bold text-green-900 dark:text-green-300">${previewStats.revenue.toFixed(0)}</p>
                    <p className="text-xs text-green-600 dark:text-green-400">services</p>
                  </div>
                  <div className="bg-red-50 dark:bg-red-900/20 rounded-lg p-2">
                    <p className="text-sm font-bold text-red-900 dark:text-red-300">{previewStats.incidentCount}</p>
                    <p className="text-xs text-red-600 dark:text-red-400">incidents</p>
                  </div>
                  <div className="bg-gray-50 dark:bg-gray-700 rounded-lg p-2">
                    <p className="text-sm font-bold text-gray-900 dark:text-white">{previewStats.requestCount}</p>
                    <p className="text-xs text-gray-500 dark:text-gray-400">requests</p>
                  </div>
                  {previewStats.problemCount > 0 && (
                    <div className="bg-orange-50 dark:bg-orange-900/20 rounded-lg p-2">
                      <p className="text-sm font-bold text-orange-900 dark:text-orange-300">{previewStats.problemCount}</p>
                      <p className="text-xs text-orange-600 dark:text-orange-400">problems</p>
                    </div>
                  )}
                  {previewStats.changeCount > 0 && (
                    <div className="bg-purple-50 dark:bg-purple-900/20 rounded-lg p-2">
                      <p className="text-sm font-bold text-purple-900 dark:text-purple-300">{previewStats.changeCount}</p>
                      <p className="text-xs text-purple-600 dark:text-purple-400">changes</p>
                    </div>
                  )}
                  {previewStats.supplyCount > 0 && (
                    <div className="col-span-2 bg-slate-50 dark:bg-slate-900/20 rounded-lg p-2">
                      <p className="text-sm font-bold text-slate-900 dark:text-slate-300">{previewStats.supplyCount} supplies · ${previewStats.suppliesCost.toFixed(0)}</p>
                      <p className="text-xs text-slate-500 dark:text-slate-400">supplies cost</p>
                    </div>
                  )}
                </div>
              </div>
            ) : null}
          </div>

          {/* Actions */}
          <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-5 space-y-3">
            <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300 uppercase tracking-wide">Export</h2>

            <button
              onClick={handleExport}
              disabled={!canExport || isExporting}
              className="w-full flex items-center justify-center gap-2 px-4 py-3 bg-blue-600 hover:bg-blue-700 disabled:bg-gray-300 dark:disabled:bg-gray-700 disabled:cursor-not-allowed text-white text-sm font-semibold rounded-lg transition-colors"
            >
              <Download className="w-4 h-4" />
              {isExporting ? 'Generating PDF...' : 'Download PDF Report'}
            </button>

            <button
              onClick={handleMarkdownExport}
              disabled={!canExport}
              title="Markdown is ideal for AI analysis — includes a duplicate detection section"
              className="w-full flex items-center justify-center gap-2 px-4 py-2.5 border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed text-gray-700 dark:text-gray-300 text-sm font-medium rounded-lg transition-colors"
            >
              <FileCode className="w-4 h-4 text-teal-500" />
              Download Markdown (AI analysis)
            </button>

            <button
              onClick={() => setShowImportModal(true)}
              disabled={!canExport}
              title="Import an edited Markdown report back into the app to apply changes"
              className="w-full flex items-center justify-center gap-2 px-4 py-2.5 border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed text-gray-700 dark:text-gray-300 text-sm font-medium rounded-lg transition-colors"
            >
              <Upload className="w-4 h-4 text-teal-500" />
              Import Edited Markdown
            </button>

            {exportMode === 'monthly' && selectedClient?.slug && (
              <button
                onClick={copyPublicUrl}
                disabled={!selectedClient}
                className="w-full flex items-center justify-center gap-2 px-4 py-2.5 border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-300 text-sm font-medium rounded-lg transition-colors disabled:opacity-50"
              >
                <Globe className="w-4 h-4" />
                Copy Public Report URL
              </button>
            )}

            {exportMode === 'project' && selectedClient?.slug && (
              <button
                onClick={copyYearConfirmUrl}
                disabled={selectedYear === 'all' || !canExport}
                title={selectedYear === 'all' ? 'Elegí un año para generar el link anual' : 'Link para que el cliente confirme las tareas e insumos del año (de los proyectos elegidos)'}
                className="w-full flex items-center justify-center gap-2 px-4 py-2.5 border border-cyan-300 dark:border-cyan-700 hover:bg-cyan-50 dark:hover:bg-cyan-900/20 text-cyan-700 dark:text-cyan-400 text-sm font-medium rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <CheckCircle2 className="w-4 h-4" />
                {selectedYear === 'all' ? 'Link anual para confirmar (elegí un año)' : `Copiar link anual ${selectedYear} para confirmar`}
              </button>
            )}

            {!selectedClient && (
              <p className="text-xs text-center text-gray-400 dark:text-gray-500">Select a client to enable export</p>
            )}
            {selectedClient && (previewStats?.taskCount ?? 0) === 0 && (
              <p className="text-xs text-center text-gray-400 dark:text-gray-500">No tasks found for this selection</p>
            )}
          </div>

          {/* Selected client info */}
          {selectedClient && (
            <div className="bg-gray-50 dark:bg-gray-800/50 rounded-xl border border-gray-200 dark:border-gray-700 p-4 space-y-1">
              <p className="text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide">Client</p>
              <p className="text-sm font-medium text-gray-900 dark:text-white">{selectedClient.name}</p>
              <p className="text-xs text-gray-500 dark:text-gray-400">${selectedClient.hourlyRate}/hour</p>
              {selectedClient.email && <p className="text-xs text-gray-500 dark:text-gray-400">{selectedClient.email}</p>}
            </div>
          )}
        </div>
      </div>

      {showImportModal && (
        <MarkdownImportModal
          tasks={currentFilteredTasks}
          onClose={() => setShowImportModal(false)}
          onApplied={() => setShowImportModal(false)}
        />
      )}
    </div>
  );
}
