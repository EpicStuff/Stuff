// ==UserScript==
// @name         ChatGPT Partial Math Copy
// @namespace    https://github.com/EpicStuff/Stuff
// @version      0.7.0
// @description  Select parts of KaTeX equations and copy LaTeX fragments, using MathML with Unicode symbols.
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @updateURL    https://raw.githubusercontent.com/EpicStuff/Stuff/main/chatgpt/partial-math-copy.user.js
// @downloadURL  https://raw.githubusercontent.com/EpicStuff/Stuff/main/chatgpt/partial-math-copy.user.js
// @run-at       document-start
// @grant        none
// @noframes
// ==/UserScript==

(() => {
	'use strict';
	if (window.__chatgptPartialMathCopyV6) return;
	window.__chatgptPartialMathCopyV6 = true;

	const css = document.createElement('style');
	css.textContent = [
		'.katex, .katex-display, .katex .katex-html, .katex .katex-html * { user-select: text !important; -webkit-user-select: text !important; }',
		'.katex .katex-mathml, .katex .katex-mathml * { user-select: none !important; -webkit-user-select: none !important; pointer-events: none !important; }'
	].join('\n');
	function attachStyle() {
		(document.head ?? document.documentElement).appendChild(css);
	}
	if (document.documentElement) attachStyle();
	else document.addEventListener('DOMContentLoaded', attachStyle, {once: true});

	const normalize = value => (value ?? '').normalize('NFKC').replace(/[\s\u200b-\u200d\u2060-\u2064\ufeff]/g, '').replace(/−/g, '-').replace(/[⋅·]/g, '·').replace(/[∣|]/g, '|');
	const elementOf = node => node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
	const leafTags = new Set(['mi', 'mn', 'mo', 'mtext', 'ms']);
		// KaTeX positions fraction pieces visually but stores the denominator before the numerator.
	// Reorder only the positioned children so visual rendering stays unchanged.
	function reorderFractions(root) {
		const fractions = [];
		if (root instanceof Element && root.matches('.katex-html .mfrac')) fractions.push(root);
		fractions.push(...(root.querySelectorAll?.('.katex-html .mfrac') ?? []));
		for (const fraction of fractions) {
			const stack = fraction.querySelector(':scope > .vlist-t > .vlist-r > .vlist');
			if (!stack) continue;
			const children = [...stack.children];
			if (children.length < 2 || !children.every(child => Number.isFinite(parseFloat(child.style.top)))) continue;
			const ordered = [...children].sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top));
			if (ordered.some((child, index) => child !== children[index])) stack.replaceChildren(...ordered);
		}
	}
	function observeFractions() {
		reorderFractions(document);
		new MutationObserver(records => {
			for (const record of records) {
				const parentFraction = elementOf(record.target)?.closest('.katex-html .mfrac');
				if (parentFraction) reorderFractions(parentFraction);
				for (const node of record.addedNodes) {
					if (node instanceof Element) reorderFractions(node);
				}
			}
		}).observe(document.documentElement, {childList: true, subtree: true});
	}
	if (document.documentElement) observeFractions();
	else document.addEventListener('DOMContentLoaded', observeFractions, {once: true});

	function mathmlMatch(math, selected, forceWhole = false) {
		const root = math.querySelector('.katex-mathml semantics > :first-child');
		const target = normalize(selected);
		if (!root || (!target && !forceWhole)) return null;

		const tokens = [];
		function collect(node) {
			if (leafTags.has(node.localName)) {
				for (const [index, character] of Array.from(node.textContent ?? '').entries()) {
					for (const char of normalize(character)) tokens.push({node, char, index});
				}
				return;
			}
			for (const child of node.children) collect(child);
		}
		collect(root);

		const text = tokens.map(token => token.char).join('');
		const start = forceWhole ? 0 : text.indexOf(target);
		if (start < 0) return null;
		const end = forceWhole ? tokens.length : start + target.length;

		const spans = new Map();
		for (let i = 0; i < tokens.length; i++) {
			for (let node = tokens[i].node; node && node !== root.parentElement; node = node.parentElement) {
				const span = spans.get(node);
				if (span) span.end = i + 1;
				else spans.set(node, {start: i, end: i + 1});
			}
		}

		function reconstruct(node) {
			const span = spans.get(node);
			if (!span || span.end <= start || span.start >= end) return '';
			const tag = node.localName;
			if (leafTags.has(tag)) {
				const subset = tokens.slice(Math.max(start, span.start), Math.min(end, span.end));
				const positions = [...new Set(subset.map(token => token.index))];
				const raw = Array.from(node.textContent ?? '');
				const value = positions.map(index => raw[index]).join('');
				return tag === 'mtext' && positions.length === raw.length ? '\\text{' + value + '}' : value;
			}
			const parts = [...node.children].map(reconstruct);
			const [a, b, c] = parts;
			switch (tag) {
				case 'mfrac': return a && b ? '\\frac{' + a + '}{' + b + '}' : (a || b || '');
				case 'msqrt': return '\\sqrt{' + parts.join('') + '}';
				case 'mroot': return a && b ? '\\sqrt[' + b + ']{' + a + '}' : (a || b || '');
				case 'msub': return a && b ? a + '_{' + b + '}' : (a || b || '');
				case 'msup': return a && b ? a + '^{' + b + '}' : (a || b || '');
				case 'msubsup': return a ? a + (b ? '_{' + b + '}' : '') + (c ? '^{' + c + '}' : '') : (b || c || '');
				case 'munder': return a && b ? a + '_{' + b + '}' : (a || b || '');
				case 'mover': return a && b ? a + '^{' + b + '}' : (a || b || '');
				case 'munderover': return a ? a + (b ? '_{' + b + '}' : '') + (c ? '^{' + c + '}' : '') : (b || c || '');
				case 'menclose':
					return node.getAttribute('notation')?.split(/\s+/).includes('box') && start <= span.start && end >= span.end ? '\\boxed{' + parts.join('') + '}' : parts.join('');
				case 'mtable': {
					const rows = parts.filter(Boolean);
					return rows.length > 1 ? '\\begin{aligned}' + rows.join('\\\\') + '\\end{aligned}' : (rows[0] ?? '');
				}
				default: return parts.join('');
			}
		}
		return reconstruct(root);
	}

	function glyphsOf(math) {
		const root = math.querySelector('.katex-html');
		if (!root) return [];
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
		const glyphs = [];
		let node;
		while ((node = walker.nextNode())) {
			for (let offset = 0; offset < node.length; offset++) {
				if (/[\s\u200b-\u200d\ufeff]/.test(node.nodeValue[offset])) continue;
				const range = document.createRange();
				range.setStart(node, offset);
				range.setEnd(node, offset + 1);
				const rect = range.getBoundingClientRect();
				if (rect.width > 0.1 && rect.height > 0.1) glyphs.push({node, offset, rect});
			}
		}
		return glyphs;
	}
	function nearestGlyph(glyphs, x, y) {
		let best = null;
		let distance = Infinity;
		for (const glyph of glyphs) {
			const {left, right, top, bottom} = glyph.rect;
			const dx = Math.max(left - x, 0, x - right);
			const dy = Math.max(top - y, 0, y - bottom);
			const score = dx * dx + 4 * dy * dy;
			if (score < distance) { best = glyph; distance = score; }
		}
		return best ? {node: best.node, offset: best.offset + (x >= (best.rect.left + best.rect.right) / 2 ? 1 : 0)} : null;
	}

	let drag = null;
	window.addEventListener('pointerdown', event => {
		if (event.button !== 0 || !event.isPrimary) return;
		const math = elementOf(event.target)?.closest('.katex');
		if (!math) return;
		const glyphs = glyphsOf(math);
		const anchor = nearestGlyph(glyphs, event.clientX, event.clientY);
		if (!anchor) return;
		drag = {id: event.pointerId, glyphs, anchor};
		event.preventDefault();
		const selection = window.getSelection();
		selection.removeAllRanges();
		selection.collapse(anchor.node, anchor.offset);
	}, true);
	window.addEventListener('pointermove', event => {
		if (!drag || drag.id !== event.pointerId) return;
		const focus = nearestGlyph(drag.glyphs, event.clientX, event.clientY);
		if (focus) window.getSelection().setBaseAndExtent(drag.anchor.node, drag.anchor.offset, focus.node, focus.offset);
		event.preventDefault();
	}, true);
	window.addEventListener('pointerup', event => {
		if (!drag || drag.id !== event.pointerId) return;
		const focus = nearestGlyph(drag.glyphs, event.clientX, event.clientY);
		if (focus) window.getSelection().setBaseAndExtent(drag.anchor.node, drag.anchor.offset, focus.node, focus.offset);
		drag = null;
	}, true);
	window.addEventListener('pointercancel', event => {
		if (drag?.id === event.pointerId) drag = null;
	}, true);

	function copiedMath(math, selected) {
		const rendered = math.querySelector('.katex-html')?.textContent ?? '';
		const whole = normalize(selected) === normalize(rendered);
		return mathmlMatch(math, selected, whole) ?? selected;
	}
	window.addEventListener('copy', event => {
		const selection = window.getSelection();
		if (!selection || selection.isCollapsed || !event.clipboardData || selection.rangeCount !== 1) return;
		const start = elementOf(selection.anchorNode)?.closest('.katex');
		const end = elementOf(selection.focusNode)?.closest('.katex');
		let result = null;
		if (start && start === end) {
			result = copiedMath(start, selection.toString());
		} else {
			const range = selection.getRangeAt(0);
			const parent = elementOf(range.commonAncestorContainer);
			if (!parent) return;
			const originals = [...parent.querySelectorAll('.katex')].filter(math => range.intersectsNode(math));
			if (!originals.length) return;
			const fragment = range.cloneContents();
			const clones = [...fragment.querySelectorAll('.katex')];
			if (clones.length !== originals.length) return;
			for (let i = 0; i < clones.length; i++) {
				const selected = clones[i].querySelector('.katex-html')?.textContent ?? '';
				clones[i].replaceWith(document.createTextNode(copiedMath(originals[i], selected)));
			}
			result = fragment.textContent;
		}
		if (result == null) return;
		event.clipboardData.setData('text/plain', result);
		event.preventDefault();
		event.stopImmediatePropagation();
	}, true);
})();
