import { browserFront } from "./browser-front";
import { nativeServer } from "./server-fixture";
import { clientLink } from "./multi-client-link";

/** Roll back even a partially acquired network/server fixture. */
export async function multiClientFixture(root: string, control: string) {
  const rollback: (() => Promise<void>)[] = [];
  try {
    const front = await browserFront(root, control);
    rollback.push(front.close);
    const server = await nativeServer(root, control, undefined, front.origin);
    rollback.push(server.close);
    const A = await clientLink(server.origin);
    rollback.push(A.close);
    const B = await clientLink(server.origin);
    rollback.push(B.close);
    const W = await clientLink(server.origin);
    rollback.push(W.close);
    front.attach(W.origin);
    return { front, server, links: { A, B, W } };
  } catch (error) {
    const closed = await Promise.allSettled(
      rollback.reverse().map((close) => close()),
    );
    throw new AggregateError(
      [
        error,
        ...closed
          .filter(
            (result): result is PromiseRejectedResult =>
              result.status === "rejected",
          )
          .map((result) => result.reason),
      ],
      "Failed to acquire owned multi-client fixture",
    );
  }
}
