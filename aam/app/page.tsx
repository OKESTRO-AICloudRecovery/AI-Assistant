export default function Page() {
  return (
    <main style={{ padding: 24, fontFamily: "sans-serif" }}>
      <h1>AAM</h1>
      <p>Auto-Action Module is running.</p>
      <p>Health check: /api/health</p>
      <p>Execute endpoint: POST /api/execute (ssh solutions)</p>
      <p>Rollback endpoint: POST /api/rollback (delegated by SRM)</p>
    </main>
  );
}
