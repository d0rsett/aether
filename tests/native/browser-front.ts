import { createServer } from "node:https";
import { request } from "node:http";
import { spawnSync } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join, resolve, sep, extname } from "node:path";
import { once } from "node:events";

/** Owned loopback TLS front for the actual browser bundle and the real native fixture. */
export async function browserFront(root: string, control: string) {
  const cert = join(control, "browser-cert.pem"),
    key = join(control, "browser-key.pem");
  const command =
    process.platform === "win32"
      ? spawnSync(
          "pwsh",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `
 $ErrorActionPreference='Stop'
 $rsa=[Security.Cryptography.RSA]::Create(2048)
 $request=[Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=localhost',$rsa,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
 $san=[Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new(); $san.AddDnsName('localhost'); $san.AddIpAddress([Net.IPAddress]::Parse('127.0.0.1')); $request.CertificateExtensions.Add($san.Build())
 $certificate=$request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5),[DateTimeOffset]::UtcNow.AddDays(1))
 [IO.File]::WriteAllText($env:AETHER_TEST_CERT,$certificate.ExportCertificatePem()); [IO.File]::WriteAllText($env:AETHER_TEST_KEY,$rsa.ExportPkcs8PrivateKeyPem())
 $certificate.Dispose(); $rsa.Dispose()
 `,
          ],
          {
            windowsHide: true,
            encoding: "utf8",
            env: {
              ...process.env,
              AETHER_TEST_CERT: cert,
              AETHER_TEST_KEY: key,
            },
          },
        )
      : spawnSync(
          "openssl",
          [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=localhost",
            "-addext",
            "subjectAltName=IP:127.0.0.1,DNS:localhost",
            "-keyout",
            key,
            "-out",
            cert,
          ],
          { encoding: "utf8" },
        );
  if (command.status !== 0)
    throw Error(command.stderr || "Test TLS setup failed");
  const mime: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".woff2": "font/woff2",
  };
  const dist = resolve(root, "dist");
  let backend: string | null = null;
  const server = createServer(
    { key: await readFile(key), cert: await readFile(cert) },
    async (req, res) => {
      if (req.url?.startsWith("/api/")) {
        if (!backend) {
          res.writeHead(503);
          res.end();
          return;
        }
        const upstream = request(
          new URL(req.url, backend),
          { method: req.method, headers: req.headers },
          (response) => {
            res.writeHead(response.statusCode ?? 502, response.headers);
            response.pipe(res);
          },
        );
        upstream.on("error", () => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
        req.pipe(upstream);
        return;
      }
      try {
        const path = decodeURIComponent(
          new URL(req.url ?? "/", "https://localhost").pathname,
        );
        const file = resolve(dist, path === "/" ? "index.html" : "." + path);
        if (!file.startsWith(dist + sep) || !(await stat(file)).isFile())
          throw Error("Not found");
        res.writeHead(200, {
          "Content-Type": mime[extname(file)] ?? "application/octet-stream",
          "Cache-Control": "no-store",
        });
        res.end(await readFile(file));
      } catch {
        res.writeHead(404);
        res.end();
      }
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw Error("Missing test listener");
  return {
    origin: `https://127.0.0.1:${address.port}`,
    attach: (origin: string) => {
      backend = origin;
    },
    close: async () => {
      server.closeAllConnections();
      if (server.listening)
        await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
