'use strict';

// 自动渲染教师工作台中的数学公式（依赖本地 static/katex/katex.min.js）：
// 1) 标准定界符：$$...$$、\[...\]、$...$、\(...\)
// 2) 模型常输出的裸公式：如 y=log_2 x、y=log_{1/2} x、log_{0.5}3>log_{0.5}5、log_2(1/4)、x^2、a_{n+1}、\frac{1}{2}
// 只处理展示文本节点，跳过输入框、代码块、已渲染的 .katex 以及 snake_case 标识符 / URL。

(function () {
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'CODE', 'PRE', 'NOSCRIPT', 'SVG']);

  // 1) 显式数学定界符
  const DELIM_RE = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([^\n]+?)\\\)|(?<!\\)\$([^\n$]+?)\$/g;

  // 2) 裸公式里的核心触发条件（必须命中其一，避免误伤普通英文/变量名）
  const BARE_TRIGGER_RE = /(?:\\(?:frac|dfrac|tfrac|sqrt|log|ln|lg|sin|cos|tan|cot|lim|sum|int|prod|le|leq|ge|geq|ne|neq|approx|equiv|pm|mp|times|div|cdot|infty|alpha|beta|gamma|delta|theta|lambda|mu|pi|sigma|omega|Delta|Sigma|Omega|in|notin|subset|subseteq|cup|cap|to|rightarrow|Rightarrow|forall|exists|vec|bar|hat|overline)\b|\b(?:log|ln|lg|sin|cos|tan|cot|sec|csc|lim|sum|prod|max|min)(?:_(?:\{[^{}]+\}|[A-Za-z0-9])|\^(?:\{[^{}]+\}|[A-Za-z0-9]))|(?:[A-Za-z0-9)]|\})\^(?:\{[^{}]+\}|[+-]?[A-Za-z0-9])|(?<![A-Za-z0-9_])[A-Za-z]_(?:\{[^{}]+\}|[0-9]|[a-z])(?![A-Za-z0-9_]))/;

  // 连续的 ASCII 数学表达式片段（不含中文、全角标点、换行）
  const BARE_SPAN_RE = /[A-Za-z0-9\\_{}^()+\-*/=<>.,|·×÷≤≥≠∞±√∈∉⊂⊆∪∩ ]+/g;

  // 明显是标识符、URL 或文件名的片段直接放过（但保留 log_2 / sin_x 等数学函数下标）
  const IGNORE_SPAN_RE = /(?:https?:\/\/|\/\/[a-z0-9.-]+|\/[a-z0-9_-]+\/|\b(?!(?:log|ln|lg|sin|cos|tan|cot|sec|csc|lim|max|min|sum|prod|exp)_)[a-z]{2,}_[a-z0-9_]+\b|\.(?:md|py|js|css|json|html|pdf|png|jpg|mp4|pptx)\b)/i;

  const FUNC_RE = /(?<!\\)\b(log|ln|lg|sin|cos|tan|cot|sec|csc|lim|max|min)\b/g;

  function escHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }

  function balanceTrim(span) {
    let lead = '';
    let tail = '';
    let core = span;
    const mLead = core.match(/^(\s+)/);
    if (mLead) { lead = mLead[1]; core = core.slice(lead.length); }
    const mTail = core.match(/([\s.,;:!?]+)$/);
    if (mTail) { tail = mTail[1]; core = core.slice(0, -tail.length); }
    // 去掉多余的未配对右括号（如 “(y=log_2 x)” 中外层的右括号）
    let depth = 0;
    for (const ch of core) {
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
    }
    while (depth < 0 && core.endsWith(')')) {
      tail = ')' + tail;
      core = core.slice(0, -1);
      depth += 1;
    }
    while (depth > 0 && core.startsWith('(')) {
      lead = lead + '(';
      core = core.slice(1);
      depth -= 1;
    }
    return { lead, core, tail };
  }

  function normalizeBareLatex(expr) {
    return expr
      .replace(FUNC_RE, '\\$1')
      .replace(/×/g, '\\times ')
      .replace(/÷/g, '\\div ')
      .replace(/≤/g, '\\le ')
      .replace(/≥/g, '\\ge ')
      .replace(/≠/g, '\\ne ')
      .replace(/∞/g, '\\infty ')
      .replace(/±/g, '\\pm ')
      .replace(/·/g, '\\cdot ');
  }

  function renderKatex(expr, displayMode) {
    if (typeof window === 'undefined' || !window.katex) return null;
    try {
      return window.katex.renderToString(expr, {
        displayMode: !!displayMode,
        throwOnError: false,
        strict: false,
      });
    } catch {
      return null;
    }
  }

  function formatPlainSegment(text) {
    if (!BARE_TRIGGER_RE.test(text)) return null;
    let changed = false;
    let out = '';
    let last = 0;
    BARE_SPAN_RE.lastIndex = 0;
    let m;
    while ((m = BARE_SPAN_RE.exec(text)) !== null) {
      const raw = m[0];
      if (!BARE_TRIGGER_RE.test(raw) || IGNORE_SPAN_RE.test(raw)) continue;
      const { lead, core, tail } = balanceTrim(raw);
      if (!core || !BARE_TRIGGER_RE.test(core)) continue;
      const rendered = renderKatex(normalizeBareLatex(core), false);
      if (!rendered) continue;
      out += escHtml(text.slice(last, m.index)) + escHtml(lead) + rendered + escHtml(tail);
      last = m.index + raw.length;
      changed = true;
    }
    if (!changed) return null;
    out += escHtml(text.slice(last));
    return out;
  }

  function formatTextToHtml(text) {
    if (!text) return null;
    const hasDelim = text.includes('$') || text.includes('\\(') || text.includes('\\[');
    if (!hasDelim) return formatPlainSegment(text);

    let changed = false;
    let out = '';
    let last = 0;
    DELIM_RE.lastIndex = 0;
    let m;
    while ((m = DELIM_RE.exec(text)) !== null) {
      const before = text.slice(last, m.index);
      if (before) {
        const plain = formatPlainSegment(before);
        if (plain != null) { out += plain; changed = true; }
        else out += escHtml(before);
      }
      const displayExpr = m[1] ?? m[2];
      const inlineExpr = m[3] ?? m[4];
      const isDisplay = displayExpr != null;
      const expr = (displayExpr ?? inlineExpr ?? '').trim();
      // 跳过类似 "$100" 的纯货币写法（如果只包含数字和逗号且没有运算符/反斜杠）
      const rendered = expr ? renderKatex(expr, isDisplay) : null;
      if (rendered) {
        out += rendered;
        changed = true;
      } else {
        out += escHtml(m[0]);
      }
      last = m.index + m[0].length;
    }
    const rest = text.slice(last);
    if (rest) {
      const plain = formatPlainSegment(rest);
      if (plain != null) { out += plain; changed = true; }
      else out += escHtml(rest);
    }
    return changed ? out : null;
  }

  function shouldSkip(node) {
    let el = node.parentElement;
    while (el) {
      if (SKIP_TAGS.has(el.tagName)) return true;
      if (el.isContentEditable) return true;
      if (el.classList && (el.classList.contains('katex') || el.classList.contains('math-skip'))) return true;
      el = el.parentElement;
    }
    return false;
  }

  let rendering = false;
  function renderMathIn(root) {
    if (!root || rendering || !window.katex) return;
    rendering = true;
    try {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const targets = [];
      let n;
      while ((n = walker.nextNode())) {
        if (!n.nodeValue || n.nodeValue.trim().length < 2) continue;
        if (shouldSkip(n)) continue;
        targets.push(n);
      }
      for (const tn of targets) {
        const html = formatTextToHtml(tn.nodeValue);
        if (html == null) continue;
        const span = document.createElement('span');
        span.className = 'math-rendered';
        span.innerHTML = html;
        tn.parentNode?.replaceChild(span, tn);
      }
    } finally {
      rendering = false;
    }
  }

  let raf = 0;
  function schedule() {
    if (raf || rendering) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      renderMathIn(document.querySelector('main') || document.body);
    });
  }

  function boot() {
    renderMathIn(document.querySelector('main') || document.body);
    const mo = new MutationObserver(() => {
      if (!rendering) schedule();
    });
    mo.observe(document.querySelector('main') || document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  if (typeof window !== 'undefined') {
    window.eduRenderMath = renderMathIn;
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
  }
})();
