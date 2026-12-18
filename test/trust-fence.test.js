/**
 * Regression tests for the Host/Origin + browser-session trust fence adapter.
 *
 * The plugin re-checks admission inside its own route handlers because it is
 * installed as a linked package that follows the Host version. DSH changed the
 * public admission API in 0.2.3 (requestRejection -> admit) and in 0.3.0 the
 * webServer applies the full fence itself before invoking a route. These tests
 * pin the adapter's preference order and fail-closed behaviour without booting
 * a Host:
 *
 *   - prefer `connection.admit()` (source policy + credentials) when present;
 *   - fall back to `connection.authentication.authenticate()` on DSH 0.2.3-0.2.x;
 *   - fall back to `connection.requestRejection()` on DSH <= 0.2.2;
 *   - a Peer from `admit()` must be passed through, so the source policy and
 *     credential check stay identical to the Host's own webServer admission;
 *   - missing / throwing / indecisive admission APIs always refuse, never admit.
 *
 * Run: `node --test test/*.test.js`
 *
 * @module dsh-settings-sync/test/trust-fence
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { rejectionOf } from '../lib/trust-fence.js'

/** A plausible browser request to a settings-sync route. */
function request(overrides = {}) {
  return {
    method: 'GET',
    url: '/settings-sync/status',
    headers: { host: '127.0.0.1:55682', cookie: 'dsh-auth-abc=v1.payload.sig' },
    socket: { destroyed: false },
    ...overrides,
  }
}

/** A ctx stub exposing only the optional `get` used by the adapter. */
function ctxWith(services = {}) {
  return {
    get(name) {
      return services[name]
    },
  }
}

describe('connection trust fence (cross-version)', () => {
  it('prefers connection.admit and passes the full request facts', () => {
    let seen
    const connection = {
      admit(facts) {
        seen = facts
        return { peer: { id: 'p1' } }
      },
      authentication: {
        authenticate() {
          assert.fail('authenticate must not be called when admit exists')
        },
      },
    }
    const rejection = rejectionOf(ctxWith(), connection, request())
    assert.equal(rejection, undefined, 'a Peer from admit passes the fence')
    assert.equal(seen.headers.host, '127.0.0.1:55682')
    assert.equal(seen.method, 'GET')
    assert.equal(seen.url, '/settings-sync/status')
    assert.equal(seen.socket.destroyed, false)
  })

  it('returns the rejection status from connection.admit', () => {
    const connection = { admit: () => ({ rejection: 403 }) }
    assert.equal(rejectionOf(ctxWith(), connection, request()), 403)
  })

  it('passes a Peer returned by admit through to the route handler', () => {
    // The Host applies the same full fence to webServer routes before calling
    // the handler; a Peer from admit() must therefore be accepted here too.
    const connection = { admit: () => ({ peer: { id: 'owner' } }) }
    assert.equal(rejectionOf(ctxWith(), connection, request()), undefined)
  })

  it('falls back to connection.authentication.authenticate', () => {
    let seen
    const auth = {
      authenticate(facts) {
        seen = facts
        return { peer: { id: 'p2' } }
      },
    }
    const connection = { authentication: auth }
    const rejection = rejectionOf(ctxWith({ 'connection.authentication': auth }), connection, request())
    assert.equal(rejection, undefined)
    assert.equal(seen.headers.host, '127.0.0.1:55682')
    assert.equal(seen.socket.destroyed, false)
  })

  it('reads connection.authentication via ctx.get, not direct property access', () => {
    let called = 0
    const auth = {
      authenticate() {
        called += 1
        return { rejection: 401 }
      },
    }
    // A cordis context proxy throws on undeclared direct property access.
    const connection = {
      get authentication() {
        throw new Error('cannot get property "connection.authentication" without inject')
      },
    }
    const rejection = rejectionOf(ctxWith({ 'connection.authentication': auth }), connection, request())
    assert.equal(rejection, 401)
    assert.equal(called, 1)
  })

  it('falls back to requestRejection on older hosts', () => {
    let called = 0
    const connection = {
      requestRejection(req) {
        called += 1
        assert.equal(req.headers.host, '127.0.0.1:55682')
        return 401
      },
    }
    assert.equal(rejectionOf(ctxWith(), connection, request()), 401)
    assert.equal(called, 1)
  })

  it('passes the request when the legacy fence passes', () => {
    const connection = { requestRejection: () => undefined }
    assert.equal(rejectionOf(ctxWith(), connection, request()), undefined)
  })

  it('fails closed with 503 when no admission API exists', () => {
    assert.equal(rejectionOf(ctxWith(), {}, request()), 503)
    assert.equal(rejectionOf(ctxWith(), undefined, request()), 503)
  })

  it('never throws, even when the admission API itself throws', () => {
    const connection = {
      admit() {
        throw new TypeError('admit is not a function')
      },
    }
    assert.equal(rejectionOf(ctxWith(), connection, request()), 503)
  })

  it('treats an undefined admit answer as a refusal', () => {
    const connection = { admit: () => undefined }
    assert.equal(rejectionOf(ctxWith(), connection, request()), 403)
  })
})
