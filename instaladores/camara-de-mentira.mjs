// Una cámara robotizada de mentira para las pruebas: habla VISCA por TCP, contesta a todo y escribe lo que le mandan.
import { createServer } from "node:net";

createServer((socket) => {
  socket.on("error", () => undefined);
  socket.on("data", (data) => { console.log(data.toString("hex")); socket.write(Uint8Array.of(0x90, 0x41, 0xff, 0x90, 0x51, 0xff)); });
}).listen(Number(process.argv[2]), "127.0.0.1", () => console.log("lista"));
