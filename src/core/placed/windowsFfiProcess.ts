import koffi from "koffi";
import { WINDOWS_FFI_WORKER_SOURCE, WORKER_CONSTANTS } from "./windowsFfiSource";

type Port = {
  postMessage: (message: unknown) => void;
  onMessage: (listener: (message: unknown) => void) => void;
};

function parentPort(): Port {
  const electronPort = (
    process as unknown as {
      parentPort?: {
        postMessage: (message: unknown) => void;
        on: (event: "message", listener: (event: { data: unknown }) => void) => void;
      };
    }
  ).parentPort;
  if (electronPort) {
    return {
      postMessage: (message) => electronPort.postMessage(message),
      onMessage: (listener) => electronPort.on("message", (event) => listener(event.data)),
    };
  }
  if (process.send) {
    const send = process.send.bind(process);
    return {
      postMessage: (message) => {
        send(message);
      },
      onMessage: (listener) => process.on("message", (message) => listener(message)),
    };
  }
  throw new Error("the Windows FFI process has no parent to answer");
}

const run = new Function("port", "koffiMod", "C", WINDOWS_FFI_WORKER_SOURCE) as (
  port: Port,
  koffiMod: typeof koffi,
  constants: typeof WORKER_CONSTANTS,
) => void;

run(parentPort(), koffi, WORKER_CONSTANTS);
