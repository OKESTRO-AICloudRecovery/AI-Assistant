export default function Page() {
  return (
    <main style={{ padding: 24, fontFamily: "sans-serif" }}>
      <h1>SRM</h1>
      <p>Solution Routing Module is running.</p>
      <p>Health check: GET /api/health</p>
      <p>Routing endpoint: POST /api/routing (n8n)</p>
      <p>Rollback endpoint: POST /api/rollback (WMS)</p>
    </main>
  );
}
