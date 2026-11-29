import type { Rule } from 'eslint';

const LETTER = /[A-Za-z]/;
const ASSIGNED_PROPS = new Set(['ariaLabel', 'title', 'textContent']);
const CALL_NAMES = new Set(['announce', 'showNotice', 'notify']);
const DIALOG_CALLS = new Set(['confirm']);

interface TextLikeNode {
  type: string;
  value?: unknown;
  quasis?: Array<{ value: { raw: string } }>;
  expressions?: unknown[];
}

function staticText(node: TextLikeNode | null | undefined): string | null {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && (!node.expressions || node.expressions.length === 0)) {
    return (node.quasis ?? []).map(q => q.value.raw).join('');
  }
  return null;
}

function hasCopyText(text: string | null): text is string {
  return text !== null && LETTER.test(text);
}

const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow hardcoded user-facing copy literals in TypeScript; use Copy / i18n catalogues.',
    },
    schema: [
      {
        type: 'object',
        properties: {
          drawCalls: {
            type: 'array',
            items: { type: 'string' },
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      noCopyLiteral: 'User-facing copy literal "{{text}}" must come from the i18n catalogue (Copy) instead of TypeScript.',
      noRenderCopyLiteral: 'Renderer draw call "{{method}}" must use the string table or user content, not literal "{{text}}".',
    },
  },
  create(context) {
    const options = (context.options[0] ?? {}) as { drawCalls?: string[] };
    const drawCalls = options.drawCalls ? new Set(options.drawCalls) : null;

    return {
      AssignmentExpression(node) {
        if (drawCalls) return;
        const left = node.left as { type: string; property?: { type: string; name?: string }; object?: { type: string; name?: string } };
        if (left.type !== 'MemberExpression' || left.property?.type !== 'Identifier') return;
        const prop = left.property.name ?? '';
        const isDocTitle = prop === 'title' && left.object?.type === 'Identifier' && left.object.name === 'document';
        if (!isDocTitle && !ASSIGNED_PROPS.has(prop)) return;
        const text = staticText(node.right as unknown as TextLikeNode);
        if (hasCopyText(text)) {
          context.report({ node: node.right, messageId: 'noCopyLiteral', data: { text } });
        }
      },
      CallExpression(node) {
        const callee = node.callee as { type: string; name?: string; property?: { type: string; name?: string } };
        const methodName = callee.type === 'Identifier'
          ? callee.name
          : callee.type === 'MemberExpression' && callee.property?.type === 'Identifier'
            ? callee.property.name
            : undefined;
        if (!methodName) return;

        if (drawCalls) {
          if (drawCalls.has(methodName) && node.arguments.length > 0) {
            const text = staticText(node.arguments[0] as unknown as TextLikeNode);
            if (hasCopyText(text)) {
              context.report({ node: node.arguments[0], messageId: 'noRenderCopyLiteral', data: { method: methodName, text } });
            }
          }
          return;
        }

        if (methodName === 'setAttribute' && node.arguments.length >= 2) {
          const attr = staticText(node.arguments[0] as unknown as TextLikeNode);
          if (attr === 'aria-label' || attr === 'title') {
            const text = staticText(node.arguments[1] as unknown as TextLikeNode);
            if (hasCopyText(text)) {
              context.report({ node: node.arguments[1], messageId: 'noCopyLiteral', data: { text } });
            }
          }
          return;
        }

        if (CALL_NAMES.has(methodName) && node.arguments.length >= 1) {
          const text = staticText(node.arguments[0] as unknown as TextLikeNode);
          if (hasCopyText(text)) {
            context.report({ node: node.arguments[0], messageId: 'noCopyLiteral', data: { text } });
          }
          return;
        }

        if (DIALOG_CALLS.has(methodName) && node.arguments.length >= 1) {
          const arg = node.arguments[0] as { type: string; properties?: Array<{ type: string; key?: { name?: string }; value?: TextLikeNode }> };
          if (arg.type === 'ObjectExpression' && arg.properties) {
            for (const p of arg.properties) {
              if (p.type !== 'Property') continue;
              const keyName = p.key?.name;
              if (keyName === 'title' || keyName === 'message' || keyName === 'confirmLabel' || keyName === 'cancelLabel') {
                const text = staticText(p.value);
                if (hasCopyText(text)) {
                  context.report({ node: p.value as unknown as Rule.Node, messageId: 'noCopyLiteral', data: { text } });
                }
              }
            }
          }
        }
      },
    };
  },
};

export default rule;
