#!/usr/bin/python3
"""Carries HTTP requests on 127.0.0.1:8080 out of the VM over a serial port.

The VM has no network card. This line is its only way out, and the page on the
other end answers nothing but model requests (see src/bridge.ts).

Both directions are JSON, one object per line:
  guest -> page  {id, method, path, body}   {id, cancel}   {ack}
  page -> guest  {id, status, type}   {id, data}   {id, end}   {time, seed}
The page waits for an ack before each next line, so the tty can't overflow.
"""
import json
import os
import queue
import select
import socket
import threading
import time
import tty
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

port = os.open("/dev/ttyS1", os.O_RDWR | os.O_NOCTTY)
tty.setraw(port)
send_lock = threading.Lock()
pending = {}
next_id = 0


def send(message):
    data = json.dumps(message).encode() + b"\n"
    with send_lock:
        while data:
            data = data[os.write(port, data):]


def read_port():
    buffer = b""
    while True:
        buffer += os.read(port, 4096)
        *lines, buffer = buffer.split(b"\n")
        for line in lines:
            try:
                message = json.loads(line)
            except ValueError:
                continue
            if "time" in message:
                # A restored snapshot wakes up with an old clock and the same
                # random state as every other sandbox. Fix both.
                time.clock_settime(time.CLOCK_REALTIME, message["time"] / 1000)
                with open("/dev/urandom", "w") as f:
                    f.write(message["seed"])
            elif message.get("id") in pending:
                pending[message["id"]].put(message)
            send({"ack": 1})


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def client_gone(self):
        if not select.select([self.connection], [], [], 0)[0]:
            return False
        try:
            return self.connection.recv(1, socket.MSG_PEEK) == b""
        except OSError:
            return True

    def forward(self):
        global next_id
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
        with send_lock:
            next_id += 1
            request_id = next_id
        inbox = pending[request_id] = queue.Queue()
        done = False
        try:
            send({"id": request_id, "method": self.command, "path": self.path, "body": body})
            while not done:
                try:
                    message = inbox.get(timeout=1)
                except queue.Empty:
                    if self.client_gone():
                        break
                    continue
                if "status" in message:
                    self.send_response(message["status"])
                    self.send_header("Content-Type", message["type"])
                    self.send_header("Transfer-Encoding", "chunked")
                    self.end_headers()
                elif "data" in message:
                    data = message["data"].encode()
                    self.wfile.write(b"%x\r\n%s\r\n" % (len(data), data))
                else:
                    done = True
                    self.wfile.write(b"0\r\n\r\n")
        except OSError:
            pass
        finally:
            del pending[request_id]
            if not done:
                self.close_connection = True
                send({"id": request_id, "cancel": True})

    do_GET = do_POST = forward


threading.Thread(target=read_port, daemon=True).start()
ThreadingHTTPServer(("127.0.0.1", 8080), Handler).serve_forever()
