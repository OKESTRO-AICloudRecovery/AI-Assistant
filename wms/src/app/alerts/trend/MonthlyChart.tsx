"use client";

import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

// 한 달치 일별 카운트 막대그래프 — x축은 일(day), y축은 발생 건수.
export default function MonthlyChart({
  data,
}: {
  data: { date: string; count: number }[];
}) {
  // x축 라벨은 "DD" 만 보여준다 (date 는 YYYY-MM-DD)
  return (
    <div className="recharts-wrap">
      <ResponsiveContainer width="100%" height={140}>
        <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" vertical={false} />
          <XAxis
            dataKey="date"
            tick={{ fontSize: 10, fill: "currentColor" }}
            tickFormatter={(v: string) => v.slice(-2)}
            interval={data.length > 16 ? 1 : 0}
          />
          <YAxis tick={{ fontSize: 10, fill: "currentColor" }} allowDecimals={false} width={24} />
          <Tooltip
            cursor={{ fill: "color-mix(in srgb, var(--wms-accent) 12%, transparent)" }}
            contentStyle={{
              fontSize: 12,
              borderRadius: 8,
              border: "1px solid var(--wms-border)",
              background: "var(--wms-surface)",
              color: "var(--wms-text)",
              boxShadow: "var(--wms-shadow-md)",
            }}
            labelStyle={{ color: "var(--wms-text)" }}
            itemStyle={{ color: "var(--wms-text)" }}
          />
          <Bar dataKey="count" fill="var(--wms-accent)" radius={[4, 4, 0, 0]} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
