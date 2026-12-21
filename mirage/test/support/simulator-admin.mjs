// JSON requests to the simulator's administration routes, with the token of the running test instance.
export function simulatorAdmin(app) {
  return async (route, { method = 'GET', body } = {}) => {
    const response = await fetch(`${app.url}/_sim/api${route}`, {
      method,
      headers: { 'x-sim-csrf': app.csrf, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
}
