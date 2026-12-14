import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';

let helmAvailable = true;
try {
  execFileSync('helm', ['version', '--short'], { stdio: 'ignore' });
} catch {
  helmAvailable = false;
}

const render = (...sets: string[]) =>
  execFileSync(
    'helm',
    ['template', 't', 'charts/mirror-gui', '-n', 'ns1', ...sets.flatMap(s => ['--set', s])],
    { encoding: 'utf8', stdio: 'pipe' },
  );

const allowedHosts = (out: string) =>
  out.match(/name: ALLOWED_HOSTS\n\s+value: "([^"]*)"/)?.[1].split(',');

// Release `t` does not contain the chart name; see mirror-gui.fullname for how it is used.
const serviceHosts = ['t', 't.ns1', 't.ns1.svc', 't.ns1.svc.cluster.local'];

// The server answers 403 to any Host header that is not localhost or listed in ALLOWED_HOSTS.
describe.skipIf(!helmAvailable)('Helm chart allowed hosts', () => {
  it('sends a localhost Host header on every probe, which would otherwise carry the pod IP', () => {
    const probes = render().match(/httpHeaders:\n\s+- name: Host\n\s+value: localhost/g);
    expect(probes).toHaveLength(3);
  });

  it('allows the Service DNS names', () => {
    expect(allowedHosts(render())).toEqual(serviceHosts);
  });

  it('also allows the Route host', () => {
    const out = render('route.enabled=true', 'route.host=mirror.example.test');
    expect(allowedHosts(out)).toEqual([...serviceHosts, 'mirror.example.test']);
  });

  it('refuses a Route without a host, since a generated host could not be allowed', () => {
    expect(() => render('route.enabled=true')).toThrow(/route\.host is required/);
  });
});
