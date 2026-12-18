"""Disposable loopback FTP/explicit-FTPS fixture for the installed Android APK."""
import datetime
import ipaddress
import json
import logging
from pathlib import Path
import sys
import threading

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
from pyftpdlib.authorizers import DummyAuthorizer
from pyftpdlib.handlers import TLS_FTPHandler
from pyftpdlib.servers import ThreadedFTPServer


def main():
    config = json.loads(sys.stdin.readline())
    root = Path(config["root"]).resolve(strict=True)
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Terma local fixture")])
    now = datetime.datetime.now(datetime.timezone.utc)
    certificate = (x509.CertificateBuilder()
                   .subject_name(subject).issuer_name(subject)
                   .public_key(key.public_key()).serial_number(x509.random_serial_number())
                   .not_valid_before(now - datetime.timedelta(minutes=1))
                   .not_valid_after(now + datetime.timedelta(days=1))
                   .add_extension(x509.SubjectAlternativeName([
                       x509.IPAddress(ipaddress.ip_address("10.0.2.2"))]), critical=False)
                   .sign(key, hashes.SHA256()))
    certificate_path = root.parent / "certificate.pem"
    key_path = root.parent / "key.pem"
    certificate_path.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(key.private_bytes(serialization.Encoding.PEM,
                                         serialization.PrivateFormat.PKCS8,
                                         serialization.NoEncryption()))
    authorizer = DummyAuthorizer()
    authorizer.add_user(config["username"], config["password"], str(root), perm="elradfmwMT")

    class Handler(TLS_FTPHandler):
        pass

    Handler.authorizer = authorizer
    Handler.certfile = str(certificate_path)
    Handler.keyfile = str(key_path)
    Handler.masquerade_address = "10.0.2.2"
    logging.getLogger("pyftpdlib").setLevel(logging.CRITICAL)
    server = ThreadedFTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, kwargs={"timeout": 0.1},
                              daemon=True)
    thread.start()
    print(json.dumps({"port": server.socket.getsockname()[1]}), flush=True)
    try:
        sys.stdin.read()
    finally:
        server.close_all()
        thread.join(timeout=3)


if __name__ == "__main__":
    main()
