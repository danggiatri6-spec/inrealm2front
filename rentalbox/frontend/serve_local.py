"""Simple local static server for the RentalBox frontend."""
import http.server
import os
import socketserver

PORT = int(os.getenv("PORT", "5178"))
os.chdir(os.path.dirname(os.path.abspath(__file__)))

with socketserver.TCPServer(("127.0.0.1", PORT), http.server.SimpleHTTPRequestHandler) as httpd:
    print(f"RentalBox Frontend running at http://127.0.0.1:{PORT}")
    httpd.serve_forever()
