/**
 * @param {import("node:http").Server} listener
 * @returns {Promise<void>}
 */
export function closeHttpServer(listener) {
  return new Promise((resolve, reject) => {
    listener.close((error) => (error ? reject(error) : resolve()))
    listener.closeAllConnections()
  })
}
