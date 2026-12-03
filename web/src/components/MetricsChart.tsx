import { useState } from "react";
import type { MemoryMetricSeriesResult } from "../api/types";

export function MetricsChart({ series }: { series: MemoryMetricSeriesResult }) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (series.points.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-[#D4DCE6] bg-[#FAFBFD] px-6 py-10 text-center text-xs text-[#64748B]">
        暂无该指标的历史记录。
      </div>
    );
  }

  const width = 680;
  const height = 240;
  const padLeft = 52;
  const padRight = 24;
  const padTop = 22;
  const padBottom = 38;
  const chartW = width - padLeft - padRight;
  const chartH = height - padTop - padBottom;

  const allValues = series.points.map((p) => p.value_num);
  if (series.ref_low !== null) allValues.push(series.ref_low);
  if (series.ref_high !== null) allValues.push(series.ref_high);

  const rawMin = Math.min(...allValues);
  const rawMax = Math.max(...allValues);
  const span = Math.max(rawMax - rawMin, 1);
  const yMin = rawMin - span * 0.14;
  const yMax = rawMax + span * 0.14;

  const xAt = (idx: number) => {
    if (series.points.length === 1) return padLeft + chartW / 2;
    return padLeft + (idx / (series.points.length - 1)) * chartW;
  };
  const yAt = (v: number) => padTop + ((yMax - v) / (yMax - yMin)) * chartH;

  const polylinePoints = series.points.map((pt, i) => `${xAt(i)},${yAt(pt.value_num)}`).join(" ");
  const yTicks = Array.from({ length: 5 }, (_, i) => yMin + ((yMax - yMin) * i) / 4);
  const hovered = hoverIdx !== null ? series.points[hoverIdx] : null;

  return (
    <div className="space-y-3">
      {/* KPI Summary Strip */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <div className="rounded-lg border border-[#E2E7EE] bg-[#FAFBFD] px-3 py-2">
          <div className="text-[11px] text-[#64748B]">最新值</div>
          <div className="mt-0.5 flex items-baseline gap-1 font-mono text-base font-semibold text-[#141923]">
            <span>{series.latest?.value_num ?? "-"}</span>
            <span className="text-xs font-normal text-[#64748B]">{series.unit}</span>
          </div>
          <div className="text-[10px] text-[#8892A2]">
            {series.latest?.measured_at.slice(0, 10) ?? ""}
          </div>
        </div>
        <div className="rounded-lg border border-[#E2E7EE] bg-[#FAFBFD] px-3 py-2">
          <div className="text-[11px] text-[#64748B]">区间极值</div>
          <div className="mt-0.5 font-mono text-sm font-semibold text-[#141923]">
            {series.min ?? "-"} ~ {series.max ?? "-"}
          </div>
          <div className="text-[10px] text-[#8892A2]">均值 {series.avg ?? "-"}</div>
        </div>
        <div className="rounded-lg border border-[#E2E7EE] bg-[#FAFBFD] px-3 py-2">
          <div className="text-[11px] text-[#64748B]">参考区间</div>
          <div className="mt-0.5 font-mono text-sm font-semibold text-[#0F766E]">
            {series.ref_low !== null || series.ref_high !== null
              ? `${series.ref_low ?? "-"} ~ ${series.ref_high ?? "-"}`
              : "未设定"}
          </div>
          <div className="text-[10px] text-[#8892A2]">共 {series.count} 条记录</div>
        </div>
        <div className="rounded-lg border border-[#E2E7EE] bg-[#FAFBFD] px-3 py-2">
          <div className="text-[11px] text-[#64748B]">超参考区间次数</div>
          <div
            className={`mt-0.5 font-mono text-base font-semibold ${
              series.abnormal_count > 0 ? "text-[#BE123C]" : "text-[#0F766E]"
            }`}
          >
            {series.abnormal_count}
          </div>
          <div className="text-[10px] text-[#8892A2]">
            {series.abnormal_count > 0 ? "建议复查关注" : "全部在正常范围"}
          </div>
        </div>
      </div>

      {/* SVG Chart */}
      <div className="relative overflow-x-auto rounded-xl border border-[#E2E7EE] bg-[#FFFFFF] p-3">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="h-[240px] w-full min-w-[420px]"
          role="img"
          aria-label={`${series.metric_label}趋势折线图`}
        >
          {/* Reference Range Shaded Band */}
          {series.ref_low !== null && series.ref_high !== null && (
            <rect
              x={padLeft}
              y={yAt(series.ref_high)}
              width={chartW}
              height={Math.max(1, yAt(series.ref_low) - yAt(series.ref_high))}
              fill="#ECFDF5"
              opacity={0.7}
            />
          )}

          {/* Horizontal Grid + Y-Axis Labels */}
          {yTicks.map((tick, idx) => {
            const y = yAt(tick);
            return (
              <g key={idx}>
                <line
                  x1={padLeft}
                  y1={y}
                  x2={width - padRight}
                  y2={y}
                  stroke="#EDF1F5"
                  strokeWidth={1}
                />
                <text
                  x={padLeft - 8}
                  y={y + 3}
                  textAnchor="end"
                  fontSize="10"
                  fill="#64748B"
                  fontFamily="ui-monospace, monospace"
                >
                  {tick.toFixed(1).replace(/\.0$/, "")}
                </text>
              </g>
            );
          })}

          {/* Reference Upper/Lower Dashed Lines */}
          {series.ref_high !== null && (
            <g>
              <line
                x1={padLeft}
                y1={yAt(series.ref_high)}
                x2={width - padRight}
                y2={yAt(series.ref_high)}
                stroke="#D97706"
                strokeWidth={1.2}
                strokeDasharray="4 4"
              />
              <text
                x={width - padRight}
                y={yAt(series.ref_high) - 4}
                textAnchor="end"
                fontSize="10"
                fill="#B45309"
              >
                上限 {series.ref_high}
              </text>
            </g>
          )}
          {series.ref_low !== null && (
            <g>
              <line
                x1={padLeft}
                y1={yAt(series.ref_low)}
                x2={width - padRight}
                y2={yAt(series.ref_low)}
                stroke="#0F766E"
                strokeWidth={1.2}
                strokeDasharray="4 4"
              />
              <text
                x={width - padRight}
                y={yAt(series.ref_low) + 12}
                textAnchor="end"
                fontSize="10"
                fill="#0F766E"
              >
                下限 {series.ref_low}
              </text>
            </g>
          )}

          {/* Data Line */}
          {series.points.length > 1 && (
            <polyline
              fill="none"
              stroke="#1D4ED8"
              strokeWidth={2.2}
              strokeLinejoin="round"
              strokeLinecap="round"
              points={polylinePoints}
            />
          )}

          {/* Data Points & X-Axis Labels */}
          {series.points.map((pt, i) => {
            const cx = xAt(i);
            const cy = yAt(pt.value_num);
            const abnormal = Boolean(pt.abnormal_flag);
            const isHover = hoverIdx === i;
            const showLabel =
              series.points.length <= 8 ||
              i === 0 ||
              i === series.points.length - 1 ||
              i % Math.ceil(series.points.length / 6) === 0;

            return (
              <g key={pt.id}>
                <circle
                  cx={cx}
                  cy={cy}
                  r={isHover ? 6 : 4.2}
                  fill={abnormal ? "#BE123C" : "#1D4ED8"}
                  stroke="#FFFFFF"
                  strokeWidth={2}
                  className="cursor-pointer transition-all"
                  onMouseEnter={() => setHoverIdx(i)}
                  onMouseLeave={() => setHoverIdx(null)}
                />
                {showLabel && (
                  <text
                    x={cx}
                    y={height - 12}
                    textAnchor="middle"
                    fontSize="10"
                    fill="#64748B"
                    fontFamily="ui-monospace, monospace"
                  >
                    {pt.measured_at.slice(5, 10)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>

        {hovered && (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#DCE5F2] bg-[#F8FAFC] px-3 py-1.5 text-xs">
            <span className="font-mono text-[#475569]">{hovered.measured_at.slice(0, 10)}</span>
            <span className="font-semibold text-[#141923]">
              {hovered.metric_label}: {hovered.value_num} {hovered.unit}
              {hovered.abnormal_flag && (
                <span className="ml-1.5 rounded bg-[#FFF1F2] px-1.5 py-0.5 text-[10px] text-[#BE123C]">
                  {hovered.abnormal_flag.toUpperCase()}
                </span>
              )}
            </span>
            {hovered.notes && <span className="text-[#5C6676]">{hovered.notes}</span>}
          </div>
        )}
      </div>
    </div>
  );
}
