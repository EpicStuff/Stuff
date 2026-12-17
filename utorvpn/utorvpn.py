#!/usr/bin/env python3
'''Launch UTORvpn SSO in the currently running Vivaldi profile.'''

import errno
import os
import shutil
import signal
import socket
import subprocess
import sys
from urllib.parse import urlsplit

GATEWAYS = {'lb01.vpn.utoronto.ca', 'lb02.vpn.utoronto.ca'}
CALLBACK_PORT = 29786


def main():
	browser = shutil.which('vivaldi') or shutil.which('vivaldi-stable')
	if not browser:
		print('Vivaldi executable not found.', file=sys.stderr)
		return 1

	with socket.socket() as connection:
		connection.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
		try:
			connection.bind(('127.0.0.1', CALLBACK_PORT))
		except OSError as error:
			if error.errno != errno.EADDRINUSE:
				raise
			print(f'Port {CALLBACK_PORT} is already occupied. Stop the previous VPN login attempt first.', file=sys.stderr)
			return 1

	command = ['openconnect-saml', '--server', 'general.vpn.utoronto.ca', '--headless', '--no-totp', '--', '--no-dtls']
	environment = dict(os.environ, PYTHONUNBUFFERED='1')
	process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1, env=environment)
	opened = False
	try:
		for line in process.stdout:
			print(line, end='', flush=True)
			candidate = line.strip()
			if not candidate.startswith('https://'):
				continue
			parsed = urlsplit(candidate)
			if not opened and parsed.scheme == 'https' and parsed.hostname in GATEWAYS and parsed.path == '/+CSCOE+/saml/sp/login':
				print('Opening authentication URL in Vivaldi...', flush=True)
				subprocess.Popen([browser, candidate], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
				opened = True
		return process.wait()
	except KeyboardInterrupt:
		print('\nStopping OpenConnect...', file=sys.stderr)
		if process.poll() is None:
			try:
				process.wait(timeout=5)
			except subprocess.TimeoutExpired:
				process.terminate()
				try:
					process.wait(timeout=3)
				except subprocess.TimeoutExpired:
					process.kill()
					process.wait()
		return 130


if __name__ == '__main__':
	sys.exit(main())
