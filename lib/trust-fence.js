/**
 * 连接的信任栅栏：跨 DSH 版本的适配层。
 *
 * ## 为什么需要这一层
 *
 * DSH 0.2.3 删掉了 `connection.requestRejection(...)`，改成
 * `connection.authentication.authenticate(...)`：
 *
 * | 版本 | 调用 | 返回 |
 * | --- | --- | --- |
 * | ≤ 0.2.2 | `connection.requestRejection({ headers })` | `number \| undefined`（拒绝时的 HTTP 状态码） |
 * | ≥ 0.2.3 | `connection.authentication.authenticate({ headers, method, url, signal, socket })` | `{ peer }` 或 `{ rejection: 401 \| 403 \| 503 }` |
 *
 * 这个插件用 link 方式装在用户机器上，宿主版本会原地升级。若只写新版调用，
 * 旧宿主上会抛 TypeError；只写旧版，新宿主上会抛 `requestRejection is not a function`
 * —— 而那个异常发生在路由 handler 里，宿主只会回一个**空响应的 400**，
 * 面板上看到的就是「接口返回 400，响应不是 JSON」，极难定位。
 *
 * 所以这里同时支持两种形态，并且**故意把异常收敛成「拒绝」而不是抛出**：
 * 信任栅栏的判断失败时，宁可拒绝这次请求，也不能让它带着未知状态穿过。
 *
 * @module dsh-gongfeng-mr/trust-fence
 */

/**
 * 判断一次请求是否应被信任栅栏拒绝。
 *
 * @param {object} connection - 宿主的 connection 服务。
 * @param {import('node:http').IncomingMessage} req - 原始请求。
 * @returns {number | undefined} 拒绝时的 HTTP 状态码；放行时返回 undefined。
 */
export function rejectionOf(connection, req) {
  const headers = req?.headers ?? {}

  // 新版：connection.authentication.authenticate(...)
  const authentication = connection?.authentication
  if (authentication !== undefined && typeof authentication.authenticate === 'function') {
    try {
      const admission = authentication.authenticate({
        headers,
        method: req?.method,
        url: req?.url,
        // node:http 的请求没有 AbortSignal，但一定要把 socket 断开状态传进去，
        // 否则 authenticate 会把一个已经断掉的 peer 当成活着的。
        socket: req?.socket === undefined || req.socket === null
          ? undefined
          : { destroyed: req.socket.destroyed === true },
      })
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
