/**
 * 连接的信任栅栏：跨 DSH 版本的适配层。
 *
 * ## 为什么需要这一层
 *
 * DSH 0.2.3 删掉了 `connection.requestRejection(...)`，改成
 * `connection.admit(request)`；更老/部分宿主上仍可用底层的
 * `connection.authentication.authenticate(...)`：
 *
 * | 版本 | 调用 | 返回 |
 * | --- | --- | --- |
 * | ≤ 0.2.2 | `connection.requestRejection({ headers })` | `number \| undefined`（拒绝时的 HTTP 状态码） |
 * | ≥ 0.2.3 | `connection.admit({ headers, ... })` | `{ peer }` 或 `{ rejection: 401 \| 403 \| 503 }` |
 * | 0.2.3+ 底层 | `connection.authentication.authenticate({ headers, ... })` | `{ peer }` 或 `{ rejection }` |
 *
 * 优先用 `admit()`：它是官方的「完整信任栅栏」入口，既做 Host/Origin 来源
 * 校验，也做凭据校验，与宿主 `webserver/authorize` 对路由施加的栅栏同源。
 * `authenticate()` 只验凭据、**不做来源校验**，单用它会漏掉 DNS rebinding /
 * 跨站请求防护。DSH 0.3.0 起 webServer.register() 的路由默认
 * `auth: 'required'`，宿主已经做过完整鉴权；插件里再单独用 `authenticate()`
 * 重验一次既冗余，又和宿主的来源策略不一致，一旦两侧事实（如 socket 状态）
 * 不同就会把合法请求误判成「请求被连接的信任栅栏拒绝」。
 *
 * 这个插件用 link 方式装在用户机器上，宿主版本会原地升级。若只写新版调用，
 * 旧宿主上会抛 TypeError；只写旧版，新宿主上会抛 `requestRejection is not a function`
 * —— 而那个异常发生在路由 handler 里，宿主只会回一个**空响应的 400**，
 * 面板上看到的就是「接口返回 400，响应不是 JSON」，极难定位。
 *
 * ## 为什么必须用 ctx.get 而不是 connection.authentication
 *
 * Cordis 的 context 代理对**未在 `inject` 里声明**的服务访问会直接抛
 * `cannot get property "connection.authentication" without inject`。
 * 插件只声明了 `connection`，`authentication` 是它下面的子服务；写
 * `connection.authentication` 会绕过声明检查并抛错 —— 又一次变成空 400。
 *
 * `ctx.get(name)` 是 cordis 官方的「不要求 inject 的读取」入口
 * （见 ReflectService.get 的文档注释），正是这个场景该用的 API。
 *
 * @module dsh-settings-sync/trust-fence
 */

/**
 * 取连接鉴权子服务，优先用 ctx.get 绕开 inject 声明检查。
 *
 * @param {object} ctx - 插件上下文（cordis Context）。
 * @param {object} connection - 宿主的 connection 服务。
 * @returns {object | undefined} 鉴权服务，或 undefined。
 */
function authenticationOf(ctx, connection) {
  // 首选：cordis 官方 API，不要求预先声明 inject。
  if (ctx !== null && typeof ctx === 'object' && typeof ctx.get === 'function') {
    try {
      const direct = ctx.get('connection.authentication')
      if (direct !== undefined && direct !== null && typeof direct.authenticate === 'function') return direct
    } catch {
      // ctx.get 在旧宿主上没有这个子服务，落到下面的兜底。
    }
  }
  // 兜底：插件已经 inject 了 connection，部分版本会允许直接读。
  try {
    const viaParent = connection?.authentication
    if (viaParent !== null && typeof viaParent === 'object' && typeof viaParent.authenticate === 'function') {
      return viaParent
    }
  } catch {
    // 不许直接读（未 inject）—— 忽略，走旧 API 分支。
  }
  return undefined
}

/**
 * 判断一次请求是否应被信任栅栏拒绝。
 *
 * @param {object} ctx - 插件上下文（cordis Context）。
 * @param {object} connection - 宿主的 connection 服务。
 * @param {import('node:http').IncomingMessage} req - 原始请求。
 * @returns {number | undefined} 拒绝时的 HTTP 状态码；放行时返回 undefined。
 */
export function rejectionOf(ctx, connection, req) {
  const headers = req?.headers ?? {}
  const facts = {
    headers,
    method: req?.method,
    url: req?.url,
    // node:http 的请求没有 AbortSignal，但一定要把 socket 断开状态传进去，
    // 否则鉴权会把一个已经断掉的 peer 当成活着的。
    socket: req?.socket === undefined || req.socket === null
      ? undefined
      : { destroyed: req.socket.destroyed === true },
  }

  // 首选：connection.admit() —— 官方完整信任栅栏（来源策略 + 凭据校验）。
  // DSH 0.2.3+ 提供；它返回的 Peer 与 webServer 路由鉴权用的是同一套，不会
  // 因为「鉴权两次」而把合法请求误判成拒绝。
  if (typeof connection?.admit === 'function') {
    try {
      const admission = connection.admit(facts)
      if (admission !== null && typeof admission === 'object' && typeof admission.rejection === 'number') {
        return admission.rejection
      }
      if (admission !== null && typeof admission === 'object' && 'peer' in admission) return undefined
      return 403
    } catch {
      return 503
    }
  }

  // 次选：connection.authentication.authenticate(...) —— 只验凭据，不验来源。
  const authentication = authenticationOf(ctx, connection)
  if (authentication !== undefined) {
    try {
      const admission = authentication.authenticate(facts)
      if (admission !== null && typeof admission === 'object' && typeof admission.rejection === 'number') {
        return admission.rejection
      }
      // 有 peer 就是放行。
      return undefined
    } catch {
      // 校验过程本身出错：拒绝，不放行。
      return 503
    }
  }

  // 旧版：connection.requestRejection(...)
  if (typeof connection?.requestRejection === 'function') {
    try {
      const rejection = connection.requestRejection({ headers })
      return typeof rejection === 'number' ? rejection : undefined
    } catch {
      return 503
    }
  }

  // 两个 API 都没有：这台机器的 DSH 版本超出本插件认识的范围。
  // 拒绝而不是放行 —— 信任栅栏失效时放行等于把所有路由暴露出去。
  return 503
}
