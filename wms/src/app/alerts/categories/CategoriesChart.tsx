"use client";

import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

const BAR_COLOR = "var(--wms-accent)";

export default function CategoriesChart({
  data,
}: {
  data: { category: string; count: number }[];
}) {
  if (data.length === 0) {
    return (
      <div style={{ padding: 20, color: "var(--wms-text-soft)" }}>표시할 카테고리가 없습니다.</div>
    );
  }
  return (
    <div className="recharts-wrap">
      <ResponsiveContainer width="100%" height={Math.max(220, data.length * 36 + 32)}>
        <BarChart
          data={data}
          layout="vertical"
          margin={{ top: 4, right: 24, left: 8, bottom: 4 }}
        >
          <CartesianGrid strokeDasharray="3 3" horizontal={false} />
          <XAxis type="number" tick={{ fontSize: 11, fill: "currentColor" }} allowDecimals={false} />
          <YAxis
            type="category"
            dataKey="category"
            tick={{ fontSize: 11, fill: "currentColor" }}
            width={200}
            interval={0}
          />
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
          <Bar dataKey="count" radius={[0, 4, 4, 0]}>
            {data.map((_, i) => (
              <Cell key={i} fill={BAR_COLOR} fillOpacity={Math.max(0.45, 1 - i * 0.08)} />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
