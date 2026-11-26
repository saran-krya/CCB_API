import { Logger } from '@nestjs/common';
import { SetupTokenService } from './setup-token.service';

const SECRET = 'a-very-long-jwt-secret-of-at-least-32-characters!!';
const build = (env: Record<string, string | undefined> = {}) => new SetupTokenService({ get: (key: string) => ({ JWT_SECRET: SECRET, ...env })[key] } as never);
const HOUR = 60 * 60 * 1000;
const T0 = Date.UTC(2026, 10, 24, 10, 0, 0);

describe('SetupTokenService — the key to the first-launch SUPER_ADMIN page (derived, so it is safe across processes and restarts)', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const announcedToken = (tokens: SetupTokenService, now = T0): string => {
    tokens.announce(now);
    return /token: (\S+)/.exec(String(warn.mock.calls[warn.mock.calls.length - 1][0]))?.[1] ?? '';
  };

  it('refuses a guess, an empty value and a missing value', () => {
    const tokens = build();
    expect(tokens.verify('guess-guess-guess-guess', T0)).toBe(false);
    expect(tokens.verify('', T0)).toBe(false);
    expect(tokens.verify(undefined, T0)).toBe(false);
  });

  it('announces the token ONCE per start, to the log, and accepts exactly that token', () => {
    const tokens = build();
    tokens.announce(T0);
    tokens.announce(T0);
    expect(warn).toHaveBeenCalledTimes(1);

    const token = /token: (\S+)/.exec(String(warn.mock.calls[0][0]))?.[1] ?? '';
    expect(token).toHaveLength(32);
    expect(tokens.verify(token, T0)).toBe(true);
    expect(tokens.verify(`${token}x`, T0)).toBe(false);
    expect(tokens.verify(token.slice(1), T0)).toBe(false);
  });

  it('MULTIPLE PROCESSES: a second API process (a cluster, an instance behind a balancer) accepts the token the first one printed — nothing is held in memory', () => {
    const first = build();
    const second = build();
    const token = announcedToken(first);

    expect(second.verify(token, T0)).toBe(true);
    expect(second.verify(token, T0 + 3 * HOUR)).toBe(true);
  });

  it('RESTARTS: a restarted process derives and prints the same token, so a lost log line is not a dead end', () => {
    const before = announcedToken(build());
    warn.mockClear();
    const after = announcedToken(build(), T0 + 2 * HOUR);

    expect(after).toBe(before);
    expect(build().verify(before, T0 + 2 * HOUR)).toBe(true);
  });

  it('EXPIRY: a token works for at least one full window (24 h) and at most two, and is replaced after that', () => {
    const tokens = build();
    const token = announcedToken(tokens);

    expect(tokens.verify(token, T0 + 23 * HOUR)).toBe(true);
    expect(tokens.verify(token, T0 + 49 * HOUR)).toBe(false);
    // the replacement is a different token, and it opens the page
    const replacement = announcedToken(build(), T0 + 49 * HOUR);
    expect(replacement).not.toBe(token);
    expect(tokens.verify(replacement, T0 + 49 * HOUR)).toBe(true);
  });

  it('SETUP_TOKEN_TTL_HOURS shortens (or lengthens, up to 168 h) a window; nonsense falls back to 24 h', () => {
    const short = build({ SETUP_TOKEN_TTL_HOURS: '1' });
    const token = announcedToken(short);
    expect(short.verify(token, T0 + 30 * 60 * 1000)).toBe(true);
    expect(short.verify(token, T0 + 3 * HOUR)).toBe(false);

    const ignored = build({ SETUP_TOKEN_TTL_HOURS: 'soon' });
    const t = announcedToken(ignored);
    expect(ignored.verify(t, T0 + 23 * HOUR)).toBe(true);
    expect(ignored.verify(t, T0 + 49 * HOUR)).toBe(false);

    const capped = build({ SETUP_TOKEN_TTL_HOURS: '100000' });
    const c = announcedToken(capped);
    expect(capped.verify(c, T0 + 200 * HOUR)).toBe(true);
    expect(capped.verify(c, T0 + 400 * HOUR)).toBe(false);
  });

  it('belongs to ONE installation: another JWT_SECRET derives another token', () => {
    const token = announcedToken(build());
    const other = new SetupTokenService({ get: (key: string) => ({ JWT_SECRET: 'another-installation-secret-of-32-characters+' })[key] } as never);
    expect(other.verify(token, T0)).toBe(false);
  });

  it('the log line carries the token and nothing else sensitive — never the secret it is derived from', () => {
    announcedToken(build());
    expect(String(warn.mock.calls[0][0])).not.toContain(SECRET);
  });

  it('uses INITIAL_SETUP_TOKEN when it is long enough: it does not expire by time, is never printed, and is the same on every process', () => {
    const fixed = 'a-fixed-installer-token-1';
    const a = build({ INITIAL_SETUP_TOKEN: fixed });
    const b = build({ INITIAL_SETUP_TOKEN: fixed });
    a.announce(T0);

    expect(a.verify(fixed, T0)).toBe(true);
    expect(b.verify(fixed, T0 + 400 * HOUR)).toBe(true);
    expect(String(warn.mock.calls[0][0])).not.toContain(fixed);
  });

  it('ignores a too-short INITIAL_SETUP_TOKEN (and says so once) and falls back to the derived one', () => {
    const tokens = build({ INITIAL_SETUP_TOKEN: 'short' });
    tokens.announce(T0);

    expect(tokens.verify('short', T0)).toBe(false);
    expect(warn.mock.calls.filter((call) => /shorter than 16 characters/.test(String(call[0])))).toHaveLength(1);
    expect(announcedToken(tokens)).toHaveLength(32);
  });

  it('this process stops accepting once it has seen the first SUPER_ADMIN created — and stays silent', () => {
    const tokens = build({ INITIAL_SETUP_TOKEN: 'a-fixed-installer-token-1' });
    tokens.announce(T0);
    tokens.consume();

    expect(tokens.verify('a-fixed-installer-token-1', T0)).toBe(false);
    warn.mockClear();
    build().consume();
    const spent = build();
    spent.consume();
    spent.announce(T0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('cannot be derived without JWT_SECRET (the API does not start without it)', () => {
    const none = new SetupTokenService({ get: () => undefined } as never);
    expect(() => none.verify('anything-anything-1', T0)).toThrow(/JWT_SECRET/);
  });
});
