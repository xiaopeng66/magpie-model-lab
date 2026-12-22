import { join, resolve } from 'node:path';

export function hostEnvironment(inherited, { root, bun, gatewayUrl, webKey }) {
  const allowed = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|LANG|LC_[A-Z_]+|TZ|TERM)$/i;
  const env = Object.fromEntries(Object.entries(inherited).filter(([name]) => allowed.test(name)));
  const home = join(root, 'home');
  return Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
    TEMP: join(root, 'temp'), TMP: join(root, 'temp'), TMPDIR: join(root, 'temp'),
    XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: join(root, 'cache'), XDG_DATA_HOME: join(root, 'data'), XDG_STATE_HOME: join(root, 'state'),
    MAGPIE_NO_ACCOUNTS: '1', MAGPIE_BUN: resolve(bun),
    MAGPIE_ADDR: new URL(gatewayUrl).host, MAGPIE_GATEWAY_KEY: 'fixture', MAGPIE_PELICAN_BANK_SOURCE: gatewayUrl + '/data/', MAGPIE_WEB_KEY: webKey });
}
