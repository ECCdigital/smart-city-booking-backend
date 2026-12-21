/**
 * A webhook receiver on the loopback interface: records every request it
 * gets - headers and the raw body - and answers what the test tells it to.
 * The delivery reaches it only with `WEBHOOK_ALLOW_PRIVATE_TARGETS=true`.
 */

const http = require("http");

/**
 * @param {Object} [options]
 * @param {function(Object, number): number} [options.status] The status
 *   for a request, by the request and its index; default 204
 * @param {number} [options.delayMs] How long the receiver takes to answer
 * @returns {Promise<{ url: string, requests: Object[], close: Function }>}
 */
async function startWebhookReceiver({ status = () => 204, delayMs = 0 } = {}) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const request = {
        method: req.method,
        path: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(request);
      setTimeout(() => {
        res.statusCode = status(request, requests.length - 1);
        res.end("ignored");
      }, delayMs);
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    url: `http://127.0.0.1:${server.address().port}/hooks`,
    requests,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

module.exports = { startWebhookReceiver };
