// ==UserScript==
// @name			ChatGPT Plain Text Input
// @namespace		local
// @version			2.5.3
// @description		Replace ChatGPT's visible ProseMirror editor with a persistent plain textarea.
// @match			https://chatgpt.com/*
// @match			https://chat.openai.com/*
// @downloadURL	https://raw.githubusercontent.com/EpicStuff/Stuff/main/chatgpt/plain-text-input.user.js
// @run-at			document-start
// @grant			none
// @noframes
// ==/UserScript==

(function () {
	'use strict';

	const EDITOR_SELECTOR = '.ProseMirror[contenteditable="true"][role="textbox"]';
	const TEXTAREA_CLASS = 'chatgpt-plain-text-input';
	const USER_MESSAGE_SELECTOR = '[data-user-message-bubble="true"]';
	const DRAFT_PREFIX = 'chatgpt-plain-text-draft:';

	const LONG_PASTE_LIMIT = 10000;
	const SYNC_DELAY = 150;
	const DRAFT_DELAY = 500;
	const INSTALL_INTERVAL = 1000;

	let pendingSend = null;
	let sendObserver = null;

	function getDraftKey() {
		return `${DRAFT_PREFIX}${location.host}${location.pathname}`;
	}

	function trackDraftKey(textarea, key) {
		textarea._draftKeys ??= new Set();
		textarea._draftKeys.add(key);
	}

	function saveDraftNow(textarea) {
		const key = getDraftKey();

		trackDraftKey(textarea, key);

		if (textarea.value) {
			localStorage.setItem(key, textarea.value);
		} else {
			localStorage.removeItem(key);
		}
	}

	function scheduleDraftSave(textarea) {
		clearTimeout(textarea._draftTimer);

		textarea._draftTimer = setTimeout(() => {
			textarea._draftTimer = null;
			saveDraftNow(textarea);
		}, DRAFT_DELAY);
	}

	function flushDraftSave(textarea) {
		clearTimeout(textarea._draftTimer);
		textarea._draftTimer = null;
		saveDraftNow(textarea);
	}

	function cancelDraftSave(textarea) {
		clearTimeout(textarea._draftTimer);
		textarea._draftTimer = null;
	}

	function loadDraft(textarea) {
		const key = getDraftKey();
		const value = localStorage.getItem(key);

		trackDraftKey(textarea, key);

		if (value !== null) {
			textarea.value = value;
		}
	}

	function getBubbleText(bubble) {
		return (bubble.innerText || bubble.textContent || '').replace(/\r\n?/g, '\n').trim();
	}

	function getUserBubbleSnapshot() {
		const snapshot = new Map();

		for (const bubble of document.querySelectorAll(USER_MESSAGE_SELECTOR)) {
			snapshot.set(bubble, getBubbleText(bubble));
		}

		return snapshot;
	}

	function syncToProseMirror(textarea, editor) {
		const text = textarea.value.replace(/\r\n?/g, '\n');

		if (textarea._lastSyncedText === text) {
			return;
		}

		const fragment = document.createDocumentFragment();

		for (const line of text.split('\n')) {
			const paragraph = document.createElement('p');

			if (line) {
				paragraph.textContent = line;
			} else {
				paragraph.appendChild(document.createElement('br'));
			}

			fragment.appendChild(paragraph);
		}

		editor.replaceChildren(fragment);

		textarea._lastSyncedText = text;

		editor.dispatchEvent(new InputEvent('input', {
			bubbles: true,
			cancelable: true,
			inputType: 'insertText',
			data: null,
		}));
	}

	function scheduleProseMirrorSync(textarea, editor) {
		clearTimeout(textarea._syncTimer);

		textarea._syncTimer = setTimeout(() => {
			textarea._syncTimer = null;

			if (textarea.isConnected && editor.isConnected) {
				syncToProseMirror(textarea, editor);
			}
		}, SYNC_DELAY);
	}

	function flushProseMirrorSync(textarea, editor) {
		clearTimeout(textarea._syncTimer);
		textarea._syncTimer = null;

		syncToProseMirror(textarea, editor);
	}

	function cancelProseMirrorSync(textarea) {
		clearTimeout(textarea._syncTimer);
		textarea._syncTimer = null;
	}

	function copyAppearance(editor, textarea) {
		const style = getComputedStyle(editor);

		textarea.style.fontFamily = style.fontFamily;
		textarea.style.fontSize = style.fontSize;
		textarea.style.fontWeight = style.fontWeight;
		textarea.style.fontStyle = style.fontStyle;
		textarea.style.lineHeight = style.lineHeight;
		textarea.style.letterSpacing = style.letterSpacing;
		textarea.style.wordSpacing = style.wordSpacing;
		textarea.style.paddingTop = style.paddingTop;
		textarea.style.paddingRight = style.paddingRight;
		textarea.style.paddingBottom = style.paddingBottom;
		textarea.style.paddingLeft = style.paddingLeft;
		textarea.style.textAlign = style.textAlign;
		textarea.style.textIndent = style.textIndent;
		textarea.style.tabSize = style.tabSize;
		textarea.style.direction = style.direction;
		textarea.style.textRendering = style.textRendering;
	}

	function pasteFiles(root, event) {
		if (!event.clipboardData) {
			return false;
		}

		const files = [...event.clipboardData.items].filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean);

		if (!files.length) {
			return false;
		}

		const input = root.querySelector('input[aria-label="Attach photos or videos"]') || root.querySelector('input[aria-label="Attach photos"]') || root.querySelector('input[aria-label="Attach files"]');

		if (!input) {
			return false;
		}

		event.preventDefault();
		event.stopImmediatePropagation();

		const transfer = new DataTransfer();

		for (const file of files) {
			transfer.items.add(file);
		}

		input.files = transfer.files;

		input.dispatchEvent(new Event('input', {
			bubbles: true,
		}));

		input.dispatchEvent(new Event('change', {
			bubbles: true,
		}));

		return true;
	}

	function insertPlainText(textarea, text) {
		const start = textarea.selectionStart ?? textarea.value.length;
		const end = textarea.selectionEnd ?? start;

		textarea.setRangeText(text, start, end, 'end');

		textarea.dispatchEvent(new InputEvent('input', {
			bubbles: true,
			cancelable: false,
			inputType: 'insertFromPaste',
			data: text,
		}));
	}

	function pasteLongText(textarea, editor, event) {
		flushProseMirrorSync(textarea, editor);

		const transfer = new DataTransfer();
		const text = event.clipboardData.getData('text/plain');
		const html = event.clipboardData.getData('text/html');

		transfer.setData('text/plain', text);

		if (html) {
			transfer.setData('text/html', html);
		}

		editor.dispatchEvent(new ClipboardEvent('paste', {
			bubbles: true,
			cancelable: true,
			clipboardData: transfer,
		}));
	}

	function handleTextPaste(textarea, editor, event) {
		if (!event.clipboardData) {
			return false;
		}

		const text = event.clipboardData.getData('text/plain');

		if (!text) {
			return false;
		}

		event.preventDefault();
		event.stopImmediatePropagation();

		if (text.length > LONG_PASTE_LIMIT) {
			pasteLongText(textarea, editor, event);
			return true;
		}

		insertPlainText(textarea, text);

		return true;
	}

	function getSendButton(root) {
		return root.querySelector('button[data-testid="send-button"]') || root.querySelector('button[aria-label="Send message"]') || root.querySelector('button[type="submit"]');
	}

	function clearDraftKeys(keys) {
		for (const key of keys) {
			localStorage.removeItem(key);
		}
	}

	function stopSendObserver() {
		if (!sendObserver) {
			return;
		}

		sendObserver.disconnect();
		sendObserver = null;
	}

	function completePendingSend() {
		if (!pendingSend) {
			return;
		}

		const sent = pendingSend;

		pendingSend = null;
		stopSendObserver();

		clearDraftKeys(sent.draftKeys);

		if (sent.textarea.isConnected) {
			if (sent.textarea.value === sent.text) {
				cancelDraftSave(sent.textarea);
				cancelProseMirrorSync(sent.textarea);

				sent.textarea.value = '';
				sent.textarea._lastSyncedText = '';

				if (sent.textarea._draftKeys) {
					clearDraftKeys(sent.textarea._draftKeys);
				}
			} else {
				saveDraftNow(sent.textarea);
			}
		}

		for (const textarea of document.querySelectorAll(`.${TEXTAREA_CLASS}`)) {
			if (textarea === sent.textarea || textarea.value !== sent.text) {
				continue;
			}

			cancelDraftSave(textarea);
			cancelProseMirrorSync(textarea);

			textarea.value = '';
			textarea._lastSyncedText = '';

			if (textarea._draftKeys) {
				clearDraftKeys(textarea._draftKeys);
			}
		}
	}

	function checkBubble(bubble) {
		if (!pendingSend || !bubble) {
			return false;
		}

		const text = getBubbleText(bubble);
		const existedBefore = pendingSend.bubblesBefore.has(bubble);
		const previousText = pendingSend.bubblesBefore.get(bubble);

		if (!existedBefore || previousText !== text) {
			completePendingSend();
			return true;
		}

		return false;
	}

	function checkMutationForUserBubble(record) {
		if (!pendingSend) {
			return;
		}

		const candidates = new Set();

		if (record.target instanceof Element) {
			const bubble = record.target.closest(USER_MESSAGE_SELECTOR);

			if (bubble) {
				candidates.add(bubble);
			}
		} else if (record.target.parentElement) {
			const bubble = record.target.parentElement.closest(USER_MESSAGE_SELECTOR);

			if (bubble) {
				candidates.add(bubble);
			}
		}

		for (const node of record.addedNodes) {
			if (!(node instanceof Element)) {
				continue;
			}

			if (node.matches(USER_MESSAGE_SELECTOR)) {
				candidates.add(node);
			}

			const parentBubble = node.closest(USER_MESSAGE_SELECTOR);

			if (parentBubble) {
				candidates.add(parentBubble);
			}

			for (const bubble of node.querySelectorAll(USER_MESSAGE_SELECTOR)) {
				candidates.add(bubble);
			}
		}

		for (const bubble of candidates) {
			if (checkBubble(bubble)) {
				return;
			}
		}
	}

	function startSendObserver() {
		stopSendObserver();

		sendObserver = new MutationObserver(records => {
			for (const record of records) {
				if (!pendingSend) {
					return;
				}

				checkMutationForUserBubble(record);
			}
		});

		sendObserver.observe(document.body, {
			childList: true,
			subtree: true,
			characterData: true,
		});
	}

	function armSend(textarea) {
		const currentKey = getDraftKey();

		trackDraftKey(textarea, currentKey);
		flushDraftSave(textarea);

		pendingSend = {
			text: textarea.value,
			textarea,
			draftKeys: new Set(textarea._draftKeys),
			bubblesBefore: getUserBubbleSnapshot(),
		};

		startSendObserver();
	}

	function getComposerRoot(editor) {
		for (let node = editor.parentElement; node && node !== document.body; node = node.parentElement) {
			if (node.querySelector('input[type=\'file\']')) {
				return node;
			}
		}

		return editor.closest('[data-composer-body]')?.parentElement ?? editor.parentElement;
	}

	function install(editor) {
		if (!editor.isConnected) {
			return;
		}

		const root = getComposerRoot(editor);
		const host = editor.parentElement;

		if (!root || !host) {
			return;
		}

		const currentTextarea = [...host.children].find(element => element.classList?.contains(TEXTAREA_CLASS));

		if (currentTextarea) {
			return;
		}

		for (const staleTextarea of root.querySelectorAll(`.${TEXTAREA_CLASS}`)) {
			staleTextarea.remove();
		}

		const textarea = document.createElement('textarea');

		textarea.className = TEXTAREA_CLASS;
		textarea.placeholder = editor.getAttribute('aria-label') || 'Ask ChatGPT';
		textarea.spellcheck = true;
		textarea.wrap = 'soft';
		textarea.rows = 1;

		copyAppearance(editor, textarea);

		host.style.display = 'grid';
		host.style.gridTemplateColumns = 'minmax(0, 1fr)';
		host.style.flex = '1 1 0%';
		host.style.width = 'auto';
		host.style.minWidth = '0';
		host.style.maxWidth = 'none';
		host.style.alignSelf = 'stretch';

		editor.style.gridArea = '1 / 1';
		editor.style.width = '100%';
		editor.style.minWidth = '0';
		editor.style.visibility = 'hidden';
		editor.style.pointerEvents = 'none';
		editor.style.caretColor = 'transparent';

		textarea.style.gridArea = '1 / 1';
		textarea.style.width = '100%';
		textarea.style.height = '100%';
		textarea.style.minWidth = '0';
		textarea.style.maxWidth = 'none';
		textarea.style.alignSelf = 'stretch';
		textarea.style.boxSizing = 'border-box';
		textarea.style.resize = 'none';
		textarea.style.overflowX = 'hidden';
		textarea.style.overflowY = 'hidden';
		textarea.style.whiteSpace = 'pre-wrap';
		textarea.style.overflowWrap = 'break-word';
		textarea.style.wordBreak = 'normal';
		textarea.style.margin = '0';
		textarea.style.border = '0';
		textarea.style.outline = '0';
		textarea.style.background = 'transparent';
		textarea.style.color = 'inherit';
		textarea.style.appearance = 'none';

		host.appendChild(textarea);

		loadDraft(textarea);
		flushProseMirrorSync(textarea, editor);

		textarea.addEventListener('input', () => {
			scheduleDraftSave(textarea);
			scheduleProseMirrorSync(textarea, editor);
		});

		textarea.addEventListener('paste', event => {
			if (pasteFiles(root, event)) {
				return;
			}

			handleTextPaste(textarea, editor, event);
		}, true);

		textarea.addEventListener('keydown', event => {
			if (event.key !== 'Enter' || (!event.ctrlKey && !event.metaKey)) {
				return;
			}

			event.preventDefault();
			event.stopImmediatePropagation();

			if (!textarea.value.trim()) {
				return;
			}

			flushDraftSave(textarea);
			flushProseMirrorSync(textarea, editor);

			requestAnimationFrame(() => {
				const button = getSendButton(root);

				if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') {
					return;
				}

				armSend(textarea);
				button.click();
			});
		});

		root.addEventListener('click', event => {
			const button = event.target.closest?.('button[data-testid="send-button"], button[aria-label="Send message"], button[type="submit"]');

			if (!button || !textarea.value.trim()) {
				return;
			}

			flushDraftSave(textarea);
			flushProseMirrorSync(textarea, editor);

			if (!pendingSend || pendingSend.text !== textarea.value) {
				armSend(textarea);
			}
		}, true);

		window.addEventListener('pagehide', () => {
			if (textarea.value) {
				flushDraftSave(textarea);
			}
		});
	}

	function installAll() {
		for (const editor of document.querySelectorAll(EDITOR_SELECTOR)) {
			install(editor);
		}
	}

	function start() {
		installAll();
		setInterval(installAll, INSTALL_INTERVAL);
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', start, {
			once: true,
		});
	} else {
		start();
	}
})();
