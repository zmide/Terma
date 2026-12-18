import {defineComponent, h, ref, type PropType} from 'vue';
import type {PerformanceHistoryPoint} from './performance-sampler';
import {smoothPath, downsamplePerformanceHistory, chartCeiling, formatByteRate} from './performance-chart';

export type ChartSeries = {key: 'cpu' | 'memory' | 'rx' | 'tx' | 'diskRead' | 'diskWrite'; label: string; tone: string};
export type ChartOptions = {kind: 'cpu' | 'memory' | 'network' | 'disk'; title: string; series: ChartSeries[]; unit: 'percent' | 'rate'; empty: string};

const width = 320, height = 92, padding = 6;
const valueText = (value: number | null | undefined, unit: ChartOptions['unit']) =>
  value === null || value === undefined ? '—' : unit === 'percent' ? `${value.toFixed(1)} %` : formatByteRate(value);
const sampleTime = (timestamp: number, language: string) => new Date(timestamp).toLocaleString(language, {
  month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'
});

const PerformanceTrendChart = defineComponent({
  name: 'PerformanceTrendChart',
  props: {
    kind: {type:String as PropType<ChartOptions['kind']>, required:true},
    title: {type:String, required:true}, unit: {type:String as PropType<ChartOptions['unit']>, required:true},
    empty: {type:String, required:true}, hint: {type:String, required:true}, language: {type:String, required:true},
    series: {type:Array as PropType<ChartSeries[]>, required:true},
    points: {type:Array as PropType<PerformanceHistoryPoint[]>, required:true}
  },
  setup(props) {
    const hoverTime = ref<number | null>(null);
    function hover(event: PointerEvent) {
      const points = props.points;
      if (!points.length) return;
      const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
      if (!rect.width) return;
      const start = points[0].t, end = points[points.length - 1].t;
      const viewX = Math.max(padding, Math.min(width - padding, (event.clientX - rect.left) / rect.width * width));
      const target = start + (viewX - padding) / (width - padding * 2) * (end - start);
      let low = 0, high = points.length - 1;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (points[middle].t < target) low = middle + 1; else high = middle;
      }
      const next = Math.min(points.length - 1, low);
      const previous = Math.max(0, next - 1);
      hoverTime.value = Math.abs(points[next].t - target) < Math.abs(points[previous].t - target) ? points[next].t : points[previous].t;
    }
    function keydown(event: KeyboardEvent) {
      const points = props.points;
      if (!points.length) return;
      if (event.key === 'Escape') {hoverTime.value = null; return;}
      if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault(); hoverTime.value = points[event.key === 'Home' ? 0 : points.length - 1].t; return;
      }
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const current = hoverTime.value === null ? points.length - 1 : points.findIndex(point => point.t === hoverTime.value);
      const step = event.key === 'ArrowLeft' ? -1 : 1;
      hoverTime.value = points[Math.max(0, Math.min(points.length - 1, (current < 0 ? points.length - 1 : current) + step))].t;
    }
    return () => {
      const points = props.points;
      const start = points[0]?.t ?? 0, end = points.at(-1)?.t ?? 0;
      const hasData = points.some(point => props.series.some(item => {
        const value = point[item.key]; return value !== null && Number.isFinite(value);
      }));
      const maximum = props.unit === 'percent' ? 100 : chartCeiling(Math.max(0, ...points.flatMap(point => props.series.map(item => point[item.key] ?? 0))));
      const x = (t: number) => padding + (end > start ? (t - start) / (end - start) : 0.5) * (width - padding * 2);
      const y = (value: number) => height - padding - Math.max(0, Math.min(maximum, value)) / maximum * (height - padding * 2);
      const round = (value: number) => Math.round(value * 100) / 100;
      const series = props.series.map(item => {
        const segments: Array<Array<{x: number; y: number}>> = [];
        let current: Array<{x: number; y: number}> = [];
        for (const point of points) {
          const value = point[item.key];
          if (value === null || !Number.isFinite(value)) {if (current.length) segments.push(current); current = []; continue;}
          current.push({x:x(point.t), y:y(value)});
        }
        if (current.length) segments.push(current);
        return {item, curves:segments.map(segment => {
          const line = smoothPath(segment);
          return {line, area:segment.length > 1
            ? `${line} L ${round(segment.at(-1)!.x)} ${height - padding} L ${round(segment[0].x)} ${height - padding} Z` : ''};
        })};
      });
      const latest = points.at(-1);
      const legend = props.series.map(item => h('span', {class:`panel-performance-legend is-${item.tone}`, 'data-panel-series':item.tone}, [
        h('i', {'aria-hidden':'true'}), h('span', null, item.label), h('b', null, valueText(latest?.[item.key], props.unit))
      ]));
      const hovered = hoverTime.value === null ? null : (() => {
        let nearest = points[0];
        for (const point of points) if (Math.abs(point.t - hoverTime.value!) < Math.abs(nearest.t - hoverTime.value!)) nearest = point;
        return nearest;
      })();
      const hoverX = hovered ? x(hovered.t) : 0;
      const frame = h('div', {class:'panel-performance-chart-frame', tabindex:0, role:'group',
        'aria-label':`${props.title} · ${props.hint}`, 'data-panel-chart-frame':props.kind,
        onPointermove:hover, onPointerdown:hover, onPointerleave:() => {hoverTime.value = null;},
        onPointercancel:() => {hoverTime.value = null;}, onKeydown:keydown,
        onFocus:() => {if (hoverTime.value === null) hoverTime.value = points.at(-1)?.t ?? null;},
        onBlur:() => {hoverTime.value = null;}
      }, [
        h('svg', {class:'panel-performance-chart', viewBox:`0 0 ${width} ${height}`, preserveAspectRatio:'none', 'aria-hidden':'true'}, [
          ...[0.25, 0.5, 0.75].map(fraction => h('line', {class:'panel-performance-gridline', x1:padding, x2:width - padding,
            y1:padding + fraction * (height - padding * 2), y2:padding + fraction * (height - padding * 2)})),
          ...series.flatMap(({item, curves}) => curves.flatMap(({line, area}) => [
            ...(area ? [h('path', {class:`panel-performance-area is-${item.tone}`, d:area})] : []),
            h('path', {class:`panel-performance-line is-${item.tone}`, d:line, 'vector-effect':'non-scaling-stroke'})
          ]))
        ]),
        hovered ? h('div', {class:'panel-performance-chart-overlay', 'aria-hidden':'true'}, [
          h('i', {class:'panel-performance-crosshair', 'data-panel-chart-crosshair':'', style:{left:`${hoverX / width * 100}%`}}),
          ...props.series.flatMap(item => {
            const value = hovered[item.key];
            return value !== null && Number.isFinite(value) ? [h('i', {class:`panel-performance-marker is-${item.tone}`,
              'data-panel-chart-marker':item.tone, style:{left:`${hoverX / width * 100}%`, top:`${y(value) / height * 100}%`}})] : [];
          })
        ]) : null,
        hovered ? h('div', {class:`panel-performance-tooltip is-${hoverX <= width / 2 ? 'right' : 'left'}`, 'data-panel-chart-tooltip':'', role:'tooltip'}, [
          h('time', {class:'panel-performance-tooltip-time', datetime:new Date(hovered.t).toISOString(), 'data-panel-chart-hover-time':''}, sampleTime(hovered.t, props.language)),
          h('span', {class:'panel-performance-tooltip-rows'}, props.series.map(item => h('span', {class:`panel-performance-tooltip-row is-${item.tone}`, 'data-panel-tooltip-series':item.tone}, [
            h('i', {'aria-hidden':'true'}), h('span', null, item.label), h('b', null, valueText(hovered[item.key], props.unit))
          ])))
        ]) : null
      ]);
      return h('section', {class:'panel-performance-card', 'data-panel-chart':props.title, 'data-panel-chart-key':props.kind}, [
        h('header', {class:'panel-performance-card-head'}, [h('h4', null, props.title), h('div', {class:'panel-performance-legend-row'}, legend)]),
        h('div', {class:'panel-performance-plot'}, hasData ? [
          frame,
          h('div', {class:'panel-performance-chart-labels', 'aria-hidden':'true'}, [
            h('span', null, new Date(start).toLocaleTimeString(props.language, {hour:'2-digit', minute:'2-digit'})),
            h('span', null, new Date(end).toLocaleTimeString(props.language, {hour:'2-digit', minute:'2-digit'}))
          ])
        ] : h('p', {class:'panel-performance-empty-chart'}, props.empty))
      ]);
    };
  }
});

export function trendChart(options: ChartOptions, history: PerformanceHistoryPoint[], text: (key: string) => string) {
  return h(PerformanceTrendChart, {key:options.kind, kind:options.kind, title:options.title, unit:options.unit,
    empty:options.empty, hint:text('performance_hover_hint'), language:document.documentElement.lang,
    series:options.series, points:downsamplePerformanceHistory(history, 160)});
}
