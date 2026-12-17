// ==UserScript==
// @name         UTORvpn SSO callback
// @namespace    local.utorvpn
// @version      1.0.1
// @description  Send U of T's Cisco SSO cookie to the local OpenConnect helper.
// @match        https://lb01.vpn.utoronto.ca/+CSCOE+/saml_ac_login.html*
// @match        https://lb02.vpn.utoronto.ca/+CSCOE+/saml_ac_login.html*
// @run-at       document-idle
// @noframes
// @grant        GM.cookie
// @grant        GM.xmlHttpRequest
// @grant        window.close
// @connect      127.0.0.1
// ==/UserScript==

(async () => {
	'use strict';

	const cookieName = 'acSamlv2Token';
	const callbackUrl = 'http://127.0.0.1:29786/callback';

	try {
		for (let attempt = 0; attempt < 20; attempt++) {
			const cookies = await GM.cookie.list({ url: location.href, name: cookieName });
			const token = cookies.find(cookie => cookie.name === cookieName)?.value;
			if (token) {
				const response = await GM.xmlHttpRequest({
					method: 'POST',
					url: callbackUrl,
					headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
					data: new URLSearchParams({ token }).toString(),
					anonymous: true,
					timeout: 10000,
				});
				if (response.status !== 200) {
					throw new Error(`Callback failed with HTTP ${response.status}`);
				}
				console.info('UTORvpn: SSO token delivered to local OpenConnect callback.');
				window.close();
				return;
			}
			await new Promise(resolve => setTimeout(resolve, 500));
		}
		throw new Error('SSO cookie not found. Enable HTTP only cookie access globally and for this script in Violentmonkey.');
	} catch (error) {
		console.error('UTORvpn:', error);
	}
})();
