// ==UserScript==
// @name         ChatGPT Partial Math Copy
// @namespace    https://github.com/EpicStuff/Stuff
// @version      0.6.0
// @description  Select parts of KaTeX equations and copy LaTeX fragments, with Unicode fallback.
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

	const normalize = value => (value ?? '').normalize('NFKC').replace(/[\s\u200b-\u200d\ufeff]/g, '').replace(/−/g, '-').replace(/[⋅·]/g, '·').replace(/[∣|]/g, '|');
	const elementOf = node => node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
	const leafTags = new Set(['mi', 'mn', 'mo', 'mtext', 'ms']);
	const symbols = {
		alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε',
		zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
		lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ',
		tau: 'τ', phi: 'ϕ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
		Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ',
		cdot: '·', times: '×', div: '÷', leq: '≤', geq: '≥', neq: '≠',
		pm: '±', infty: '∞', sum: '∑', prod: '∏', int: '∫',
		partial: '∂', nabla: '∇', cdots: '⋯', ldots: '…',
		land: '∧', wedge: '∧', lor: '∨', vee: '∨', mid: '|', vert: '|', lvert: '|', rvert: '|',
		sin: 'sin', cos: 'cos', tan: 'tan', ln: 'ln', log: 'log', exp: 'exp'
	};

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

	function sourceMatch(source, selected) {
		const target = normalize(selected);
		if (!target) return null;
		const atoms = [];
		for (const token of source.matchAll(/\\[a-zA-Z]+|\\[^a-zA-Z]|[{}_^]|[^]/g)) {
			const raw = token[0];
			const glyph = raw.startsWith('\\') ? (symbols[raw.slice(1)] ?? '') : (/[{}_^ \t\n]/.test(raw) ? '' : raw);
			for (const char of normalize(glyph)) atoms.push({char, start: token.index, end: token.index + raw.length});
		}
		const text = atoms.map(atom => atom.char).join('');
		const at = text.indexOf(target);
		if (at < 0 || target === text) return null;
		const first = atoms[at];
		const last = atoms[at + target.length - 1];
		if (!last) return null;
		let result = source.slice(first.start, last.end);
		let depth = 0;
		let prefix = '';
		for (let i = 0; i < result.length; i++) {
			if (result[i] === '\\' && /[{}]/.test(result[i + 1] ?? '')) { i++; continue; }
			if (result[i] === '{') depth++;
			else if (result[i] === '}') {
				if (depth) depth--;
				else prefix += '{';
			}
		}
		result = prefix + result + '}'.repeat(depth);
		return result.replace(/([a-zA-Z0-9}])\\(?=[a-zA-Z])/g, '$1 \\');
	}

	function mathmlMatch(math, selected) {
		const root = math.querySelector('.katex-mathml semantics > :first-child');
		const target = normalize(selected);
		if (!root || !target) return null;
		const tokens = [];
		function collect(node) {
			if (leafTags.has(node.localName)) {
				for (const char of normalize(node.textContent)) tokens.push({node, char});
				return;
			}
			for (const child of node.children) collect(child);
		}
		collect(root);
		const text = tokens.map(token => token.char).join('');
		const start = text.indexOf(target);
		if (start < 0) return null;
		const end = start + target.length;
		const spans = new Map();
		for (let i = 0; i < tokens.length; i++) {
			for (let node = tokens[i].node; node && node !== root.parentElement; node = node.parentElement) {
				const span = spans.get(node);
				if (span) span.end = i + 1;
				else spans.set(node, {start: i, end: i + 1});
			}
		}
		let containsFraction = false;
		function reconstruct(node) {
			const span = spans.get(node);
			if (!span || span.end <= start || span.start >= end) return '';
			const tag = node.localName;
			if (leafTags.has(tag)) {
				const from = Math.max(start, span.start) - span.start;
				const to = Math.min(end, span.end) - span.start;
				const value = Array.from(node.textContent ?? '').slice(from, to).join('');
				return tag === 'mtext' && from === 0 && to === Array.from(node.textContent ?? '').length ? '\\text{' + value + '}' : value;
			}
			const parts = [...node.children].map(reconstruct);
			const [a, b, c] = parts;
			switch (tag) {
				case 'mfrac':
					if (a && b) containsFraction = true;
					return a && b ? '\\frac{' + a + '}{' + b + '}' : (a || b || '');
				case 'msqrt': return '\\sqrt{' + parts.join('') + '}';
				case 'mroot': return a && b ? '\\sqrt[' + b + ']{' + a + '}' : (a || b || '');
				case 'msub': return a && b ? a + '_{' + b + '}' : (a || b || '');
				case 'msup': return a && b ? a + '^{' + b + '}' : (a || b || '');
				case 'msubsup': return a ? a + (b ? '_{' + b + '}' : '') + (c ? '^{' + c + '}' : '') : (b || c || '');
				case 'munder': return a && b ? a + '_{' + b + '}' : (a || b || '');
				case 'mover': return a && b ? a + '^{' + b + '}' : (a || b || '');
				case 'munderover': return a ? a + (b ? '_{' + b + '}' : '') + (c ? '^{' + c + '}' : '') : (b || c || '');
				case 'mtable': {
					const rows = parts.filter(Boolean);
					return rows.length > 1 ? '\\begin{aligned}' + rows.join('\\\\') + '\\end{aligned}' : (rows[0] ?? '');
				}
				default: return parts.join('');
			}
		}
		return {latex: reconstruct(root), containsFraction, whole: target === text};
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
		const source = math.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
		if (!source) return selected;
		const rendered = math.querySelector('.katex-html')?.textContent ?? '';
		const matched = mathmlMatch(math, selected);
		if (normalize(selected) === normalize(rendered) || matched?.whole) return source;
		if (matched?.containsFraction && matched.latex) return matched.latex;
		return sourceMatch(source, selected) ?? matched?.latex ?? selected;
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
