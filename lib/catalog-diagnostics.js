function logCatalogFailure({ route, phase, startedAt, upstreamStatus, upstreamRequestId, error }) {
  // Never log request headers, signing material, upstream bodies, or raw errors.
  console.error(JSON.stringify({
    event: 'catalog_failure',
    route,
    phase,
    elapsedMs: Date.now() - startedAt,
    ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
    ...(upstreamRequestId ? { upstreamRequestId } : {}),
    ...(error ? { errorType: error.name } : {}),
  }));
}

module.exports = { logCatalogFailure };
