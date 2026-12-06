import { createServer, request } from "node:http";
import { once } from "node:events";
import { decodeProtocol } from "../../src/protocol/codec";
import type { Message } from "../../src/protocol/types";
type WriteOperation = Extract<Message, { type: "operation" }>;
type OperationResult = Extract<Message, { type: "operation_result" }>;

export interface RecordedOperation {
  body: string;
  operation: WriteOperation;
  result: OperationResult | null;
  status: number | null;
}
/** An owned network boundary per actual client, all forwarding to one server. */
export async function clientLink(target: string) {
  let offline = false;
  let authorization = "";
  let dropReply = false;
  let next: {
    arrived: (operation: RecordedOperation) => void;
    wait: Promise<void>;
  } | null = null;
  const releases = new Set<() => void>();
  const operations: RecordedOperation[] = [];
  const requests: { ordinal: number; path: string; status: number }[] = [];
  let ordinal = 0;
  const releaseAll = () => {
    for (const release of releases) release();
    next = null;
  };
  const server = createServer((req, res) => {
    const requestOrdinal = ++ordinal;
    void (async () => {
      const path = req.url ?? "/";
      if (
        !path.startsWith("/") ||
        path.startsWith("//") ||
        new URL(path, target).origin !== new URL(target).origin
      ) {
        req.resume();
        res.writeHead(400);
        res.end();
        return;
      }
      if (typeof req.headers.authorization === "string")
        authorization = req.headers.authorization;
      let bytes: Buffer | undefined;
      let recorded: RecordedOperation | undefined;
      if (req.method === "POST" && req.url === "/api/operations") {
        const chunks: Buffer[] = [];
        let length = 0;
        for await (const chunk of req) {
          const bytes = Buffer.from(chunk);
          length += bytes.length;
          if (length > 2 * 1024 * 1024)
            throw Error("Synthetic operation exceeds fixture limit");
          chunks.push(bytes);
        }
        bytes = Buffer.concat(chunks);
        const operation = decodeProtocol(bytes.toString("utf8")).message;
        if (operation.type !== "operation") throw Error("Expected operation");
        recorded = {
          body: bytes.toString("utf8"),
          operation,
          result: null,
          status: null,
        };
        operations.push(recorded);
        if (next) {
          const gate = next;
          next = null;
          gate.arrived(recorded);
          await gate.wait;
        }
      }
      if (offline) {
        req.resume();
        res.destroy();
        return;
      }
      const current = recorded;
      const upstream = request(
        new URL(req.url ?? "/", target),
        { method: req.method, headers: req.headers },
        (response) => {
          if (!current) {
            response.once("end", () =>
              requests.push({
                ordinal: requestOrdinal,
                path,
                status: response.statusCode ?? 502,
              }),
            );
            res.writeHead(response.statusCode ?? 502, response.headers);
            response.pipe(res);
            return;
          }
          void (async () => {
            const chunks: Buffer[] = [];
            for await (const chunk of response) chunks.push(Buffer.from(chunk));
            const bytes = Buffer.concat(chunks);
            current.status = response.statusCode ?? 502;
            if (current.status === 200) {
              const result = decodeProtocol(bytes.toString("utf8")).message;
              if (result.type !== "operation_result")
                throw Error("Expected operation result");
              current.result = result;
            }
            if (dropReply) {
              dropReply = false;
              res.destroy();
              return;
            }
            res.writeHead(current.status, response.headers);
            res.end(bytes);
          })().catch(() => res.destroy());
        },
      );
      upstream.on("error", () => res.destroy());
      if (bytes) upstream.end(bytes);
      else req.pipe(upstream);
    })().catch(() => res.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw Error("Missing owned listener");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    operations,
    requests,
    get requestOrdinal() {
      return ordinal;
    },
    releaseAll,
    dropReply() {
      dropReply = true;
    },
    get authorization() {
      return authorization;
    },
    offline(value: boolean) {
      offline = value;
    },
    holdOperation() {
      if (next) throw Error("An operation gate is already armed");
      let arrived: (operation: RecordedOperation) => void = () => {};
      const ready = new Promise<RecordedOperation>((done) => {
        arrived = done;
      });
      let release = () => {};
      const wait = new Promise<void>((done) => {
        release = done;
      });
      releases.add(release);
      next = { arrived, wait };
      return { ready, release };
    },
    async close() {
      releaseAll();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
