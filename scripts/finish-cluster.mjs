// Keep the disposable data intact when a shutdown cannot be confirmed.
// Callers inject the stop command and filesystem operations for fault tests.
export function finishCluster({started,hasPid,stop,remove,retained}) {
  try {
    if (started || hasPid()) stop();
  } finally {
    if (hasPid()) retained();
    else remove();
  }
  if (hasPid()) throw new Error("PostgreSQL shutdown unconfirmed");
}
