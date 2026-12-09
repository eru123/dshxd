// The container's health check, run every 30 seconds by whatever runs the container: exit 0 once
// the proxy answers on /__health, 1 for anything else.
//
// It is a file that the health check names by path, rather than a command spelled out in the
// Dockerfile, because podman's Docker API splits a command into words and drops the quoting.
const port = process.env.PROXY_PORT || 3080;

try {
  const response = await fetch(`http://127.0.0.1:${port}/__health`);
  process.exit(response.ok ? 0 : 1);
} catch {
  process.exit(1);
}
