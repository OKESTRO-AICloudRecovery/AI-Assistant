"use client";

import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

// 차트 두 종류 — 카테고리 Top 5 막대그래프 / 7일 추이 라인차트.
// 서버 컴포넌트에서 데이터만 props 로 넘겨받고 그리기만 담당한다.
//
// 다크/라이트 대응:
//   axis tick fill / Tooltip 배경은 globals.css 의 토큰을 직접 인라인으로 박지 않고,
//   부모 .recharts-wrap 의 color 와 CSS var 를 통해 자동 전환되게 한다.
//   - tick fill="currentColor" + .recharts-wrap { color: var(--wms-text-muted) }
//   - CartesianGrid stroke 는 globals.css 에서 .recharts-cartesian-grid line override

const BAR_COLOR = "var(--wms-accent)";
const LINE_COLOR = "var(--wms-accent)";

const TOOLTIP_STYLE: React.CSSProperties = {
  fontSize: 12,
  borderRadius: 8,
  border: "1px solid var(--wms-border)",
  background: "var(--wms-surface)",
  color: "var(--wms-text)",
  boxShadow: "var(--wms-shadow-md)",
};

export function CategoryBarChart({
  data,
}: {
  data: { category: string; count: number }[];
}) {
  if (data.length === 0) {
    return <EmptyChart text="집계된 카테고리가 없습니다." />;
  }

  return (
    <div className="recharts-wrap">
      <ResponsiveContainer width="100%" height={Math.max(180, data.length * 36 + 32)}>
        <BarChart
          data={data}
          layout="vertical"
          margin={{ top: 4, right: 16, left: 8, bottom: 4 }}
        >
          <CartesianGrid strokeDasharray="3 3" horizontal={false} />
          <XAxis type="number" tick={{ fontSize: 11, fill: "currentColor" }} allowDecimals={false} />
          <YAxis
            type="category"
            dataKey="category"
            tick={{ fontSize: 11, fill: "currentColor" }}
            width={150}
            interval={0}
          />
          <Tooltip
            cursor={{ fill: "color-mix(in srgb, var(--wms-accent) 12%, transparent)" }}
            contentStyle={TOOLTIP_STYLE}
            labelStyle={{ color: "var(--wms-text)" }}
            itemStyle={{ color: "var(--wms-text)" }}
          />
          <Bar dataKey="count" radius={[0, 4, 4, 0]}>
            {data.map((_, i) => (
              <Cell key={i} fill={BAR_COLOR} fillOpacity={Math.max(0.5, 1 - i * 0.13)} />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

export function DailyTrendChart({
  data,
  height = 140,
}: {
  data: { date: string; count: number }[];
  height?: number;
}) {
  if (data.length === 0) {
    return <EmptyChart text="최근 데이터가 없습니다." />;
  }

  return (
    <div className="recharts-wrap">
      <ResponsiveContainer width="100%" height={height}>
        <LineChart data={data} margin={{ top: 8, right: 12, left: 0, bottom: 4 }}>
          <CartesianGrid strokeDasharray="3 3" />
          <XAxis
            dataKey="date"
            tick={{ fontSize: 10, fill: "currentColor" }}
            tickFormatter={(v: string) => v.slice(5)}
          />
          <YAxis
            tick={{ fontSize: 10, fill: "currentColor" }}
            allowDecimals={false}
            width={24}
          />
          <Tooltip
            contentStyle={TOOLTIP_STYLE}
            labelStyle={{ color: "var(--wms-text)" }}
            itemStyle={{ color: "var(--wms-text)" }}
          />
          <Line
            type="monotone"
            dataKey="count"
            stroke={LINE_COLOR}
            strokeWidth={2}
            dot={{ r: 3, fill: LINE_COLOR }}
            activeDot={{ r: 5 }}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

function EmptyChart({ text }: { text: string }) {
  return (
    <div
      style={{
        height: 140,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        color: "var(--wms-text-soft)",
        fontSize: 13,
      }}
    >
      {text}
    </div>
  );
}
