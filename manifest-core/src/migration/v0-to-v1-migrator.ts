import { SyntaxProfile } from '../core/profile.ts';

export interface V0MigrationOptions {
  targetProfile?: SyntaxProfile;
  convertProgramToContract?: boolean;
}

export interface V0MigrationResult {
  migratedSource: string;
  targetProfile: SyntaxProfile;
  targetHint: 'mvm' | 'web-js' | 'solana-sbf';
  changes: string[];
  warnings: string[];
}

function sanitizeModuleName(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'migrated_app'
  );
}

function mapLegacySolanaType(raw: string): string {
  const t = raw.trim().toUpperCase();
  if (t === 'NUMBER' || t === 'U64' || t === 'I64') return 'i64';
  if (t === 'BOOL' || t === 'BOOLEAN') return 'bool';
  if (t === 'STRING' || t === 'STR') return 'str';
  if (t === 'ADDRESS' || t === 'PUBKEY') return 'Address';
  return raw.trim();
}

/**
 * Translates a legacy Solana-specific `PROGRAM <Name> ... END` source into Stage 12
 * chain-neutral canonical `contract` (Professional) or `CONTRACT` (Beginner) Manifest syntax.
 */
export function migrateSolanaProgramToContract(
  source: string,
  options: { targetProfile?: SyntaxProfile } = {}
): V0MigrationResult {
  const targetProfile: SyntaxProfile = options.targetProfile || 'professional';
  const lines = source.split(/\r?\n/);
  const changes: string[] = [];
  const warnings: string[] = [];

  let contractName = 'MigratedContract';
  const stateFields: Array<{ name: string; type: string }> = [];
  const errors: Array<{ name: string; message: string }> = [];
  const events: Array<{ name: string; fields: Array<{ name: string; type: string }> }> = [];
  const methods: Array<{
    name: string;
    isInit: boolean;
    signerParams: string[];
    params: Array<{ name: string; type: string }>;
    statements: string[];
    accountAlias?: string;
  }> = [];

  let block: 'none' | 'account' | 'event' | 'instruction' = 'none';
  let currentAccountName = '';
  let currentEvent: { name: string; fields: Array<{ name: string; type: string }> } | null = null;
  let currentMethod: {
    name: string;
    isInit: boolean;
    signerParams: string[];
    params: Array<{ name: string; type: string }>;
    statements: string[];
    accountAlias?: string;
  } | null = null;

  let errSeq = 1;
  let usesToken = false;

  for (const rawLine of lines) {
    const t = rawLine.trim();
    if (!t || t.startsWith('//') || t.startsWith('#')) continue;
    if (/^APP\s+/i.test(t) || /^USE\s+SOLANA\b/i.test(t)) {
      changes.push(`Removed legacy wrapper '${t}'`);
      continue;
    }

    const progMatch = t.match(/^PROGRAM\s+([A-Za-z_][A-Za-z0-9_]*)/i);
    if (progMatch) {
      contractName = progMatch[1];
      changes.push(`Converted 'PROGRAM ${contractName}' -> canonical '${targetProfile === 'professional' ? 'contract' : 'CONTRACT'} ${contractName}'`);
      continue;
    }

    if (/^END\b/i.test(t)) {
      if (block === 'event' && currentEvent) {
        events.push(currentEvent);
        currentEvent = null;
      } else if (block === 'instruction' && currentMethod) {
        methods.push(currentMethod);
        currentMethod = null;
      }
      block = 'none';
      continue;
    }

    const accMatch = t.match(/^ACCOUNT\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s+MUT)?)?(\s+SIGNER)?/i);
    if (accMatch && block === 'none') {
      block = 'account';
      currentAccountName = accMatch[1];
      continue;
    }

    const evMatch = t.match(/^EVENT\s+([A-Za-z_][A-Za-z0-9_]*)/i);
    if (evMatch && block === 'none') {
      block = 'event';
      currentEvent = { name: evMatch[1], fields: [] };
      continue;
    }

    const ixMatch = t.match(/^INSTRUCTION\s+([A-Za-z_][A-Za-z0-9_]*)(?:\(([^)]*)\))?/i);
    if (ixMatch && block === 'none') {
      block = 'instruction';
      const name = ixMatch[1];
      const rawParams = (ixMatch[2] || '').trim();
      const params: Array<{ name: string; type: string }> = [];
      if (rawParams) {
        for (const p of rawParams.split(',')) {
          const [pn, pt] = p.split(':').map((s) => s.trim());
          if (pn) params.push({ name: pn, type: mapLegacySolanaType(pt || 'i64') });
        }
      }
      currentMethod = {
        name,
        isInit: /^init(?:ialize)?$/i.test(name),
        signerParams: [],
        params,
        statements: [],
      };
      continue;
    }

    if (block === 'account') {
      const fldMatch = t.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+)$/);
      if (fldMatch) {
        stateFields.push({ name: fldMatch[1], type: mapLegacySolanaType(fldMatch[2]) });
      }
      continue;
    }

    if (block === 'event' && currentEvent) {
      const fldMatch = t.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+)$/);
      if (fldMatch) {
        currentEvent.fields.push({ name: fldMatch[1], type: mapLegacySolanaType(fldMatch[2]) });
      }
      continue;
    }

    if (block === 'instruction' && currentMethod) {
      const signerLine = t.match(/^ACCOUNT\s+([A-Za-z_][A-Za-z0-9_]*)\s+SIGNER\b/i);
      if (signerLine) {
        const sName = signerLine[1];
        if (!currentMethod.signerParams.includes(sName)) currentMethod.signerParams.push(sName);
        continue;
      }
      const accAliasLine = t.match(/^ACCOUNT\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s+MUT)?$/i);
      if (accAliasLine) {
        currentMethod.accountAlias = accAliasLine[1];
        continue;
      }
      const reqMatch = t.match(/^REQUIRE\s+(.+)$/i);
      if (reqMatch) {
        let cond = reqMatch[1].trim().replace(/(?<![=!<>])=(?![=])/g, '==');
        if (currentMethod.accountAlias) {
          cond = cond.replace(new RegExp(`\\b${currentAccountName ? `${currentMethod.accountAlias}|${currentAccountName}` : currentMethod.accountAlias}\\.`, 'g'), '');
        }
        if (/\bsigner\b/.test(cond) && currentMethod.signerParams[0] && !currentMethod.signerParams.includes('signer')) {
          cond = cond.replace(/\bsigner\b/g, currentMethod.signerParams[0]);
        } else if (/\bsigner\b/.test(cond) && currentMethod.signerParams.length === 0) {
          currentMethod.signerParams.push('signer');
        }
        const errName = `ConstraintFailed${errSeq++}`;
        errors.push({ name: errName, message: cond });
        currentMethod.statements.push(`CHECK:${cond}:${errName}`);
        continue;
      }
      const setMatch = t.match(/^SET\s+([A-Za-z_][A-Za-z0-9_.]*)\s*(?:=|TO)\s*(.+)$/i);
      if (setMatch) {
        const lhs = setMatch[1].replace(/^[A-Za-z_][A-Za-z0-9_]*\./, '');
        let rhs = setMatch[2].trim();
        if (currentMethod.accountAlias) {
          rhs = rhs.replace(new RegExp(`\\b${currentMethod.accountAlias}\\.`, 'g'), '');
        }
        if (rhs === 'signer' && currentMethod.signerParams[0]) {
          rhs = currentMethod.signerParams[0];
        } else if (rhs === 'signer' && currentMethod.signerParams.length === 0) {
          currentMethod.signerParams.push('signer');
        }
        currentMethod.statements.push(`SET:${lhs}:${rhs}`);
        continue;
      }
      const emitMatch = t.match(/^EMIT\s+([A-Za-z_][A-Za-z0-9_]*)(?:\(([^)]*)\))?/i);
      if (emitMatch) {
        currentMethod.statements.push(`EMIT:${emitMatch[1]}:${emitMatch[2] || ''}`);
        continue;
      }
      const tokMatch = t.match(/^TOKEN::TRANSFER\(([^,]+),([^,]+),([^)]+)\)/i);
      if (tokMatch) {
        usesToken = true;
        currentMethod.statements.push(`TOKEN:${tokMatch[2].trim()}:${tokMatch[3].trim()}`);
        continue;
      }
      warnings.push(`Review migrated instruction statement '${t}' inside '${currentMethod.name}'.`);
    }
  }

  const caps = ['state'];
  if (events.length > 0) caps.push('event');
  if (usesToken) caps.push('token');

  const out: string[] = [];
  if (targetProfile === 'professional') {
    out.push(`module ${sanitizeModuleName(contractName)};`);
    out.push(`requires [${caps.join(', ')}];`);
    out.push('');
    out.push(`export contract ${contractName} {`);
    if (stateFields.length > 0) {
      out.push('    state {');
      for (const f of stateFields) out.push(`        ${f.name}: ${f.type};`);
      out.push('    }');
    }
    for (const err of errors) out.push(`    error ${err.name}();`);
    for (const ev of events) {
      out.push(`    event ${ev.name}(${ev.fields.map((f) => `${f.name}: ${f.type}`).join(', ')});`);
    }
    const qualifyStateFields = (expr: string, shadowed: Set<string>): string => {
      const stateNames = stateFields.map((f) => f.name).filter((n) => !shadowed.has(n));
      if (stateNames.length === 0) return expr;
      // Replace bare identifier occurrences not preceded by '.' or '"'
      const pattern = new RegExp(`(?<!\\.)\\b(${stateNames.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'g');
      return expr.replace(pattern, 'self.$1');
    };

    for (const m of methods) {
      const shadowed = new Set<string>([
        ...m.signerParams,
        ...m.params.map((p) => p.name),
      ]);
      const sigParams = [
        ...m.signerParams.map((s) => `${s}: Signer<Address>`),
        ...m.params.map((p) => `${p.name}: ${p.type}`),
      ].join(', ');
      const role = m.isInit ? 'init' : 'entry';
      const qualifiedStatements = m.statements.map((st) => {
        const parts = st.split(':');
        if (parts[0] === 'CHECK') {
          return `CHECK:${qualifyStateFields(parts[1], shadowed)}:${parts[2]}`;
        }
        if (parts[0] === 'SET') {
          return `SET:${qualifyStateFields(parts[1], shadowed)}:${qualifyStateFields(parts.slice(2).join(':'), shadowed)}`;
        }
        if (parts[0] === 'EMIT') {
          return `EMIT:${parts[1]}:${qualifyStateFields(parts.slice(2).join(':'), shadowed)}`;
        }
        if (parts[0] === 'TOKEN') {
          return `TOKEN:${qualifyStateFields(parts[1], shadowed)}:${qualifyStateFields(parts.slice(2).join(':'), shadowed)}`;
        }
        return st;
      });
      const touchesState =
        m.isInit ||
        qualifiedStatements.some((s) => s.startsWith('SET:') || /\bself\./.test(s));
      const effs = [
        ...new Set([
          ...(touchesState ? ['state'] : []),
          ...(qualifiedStatements.some((s) => s.startsWith('EMIT:')) ? ['event'] : []),
          ...(qualifiedStatements.some((s) => s.startsWith('TOKEN:')) ? ['token'] : []),
        ]),
      ];
      const effClause = effs.length > 0 ? ` effects(${effs.join(', ')})` : '';
      out.push(`    ${role} fn ${m.name}(${sigParams})${effClause} {`);
      for (const st of qualifiedStatements) {
        if (st.startsWith('CHECK:')) {
          const [, cond, errName] = st.split(':');
          out.push(`        check ${cond} else fail ${errName}();`);
        } else if (st.startsWith('SET:')) {
          const [, lhs, ...rhsParts] = st.split(':');
          out.push(`        ${lhs} = ${rhsParts.join(':')};`);
        } else if (st.startsWith('EMIT:')) {
          const [, evName, ...argParts] = st.split(':');
          out.push(`        emit ${evName}(${argParts.join(':')});`);
        } else if (st.startsWith('TOKEN:')) {
          const [, toExpr, ...amtParts] = st.split(':');
          out.push(`        token.transfer(${toExpr}, ${amtParts.join(':')});`);
        }
      }
      out.push('    }');
    }
    out.push('}');
  } else {
    out.push(`MODULE ${sanitizeModuleName(contractName)}`);
    out.push(`REQUIRES ${caps.join(', ')}`);
    out.push('');
    out.push(`CONTRACT ${contractName}`);
    if (stateFields.length > 0) {
      out.push('    STATE');
      for (const f of stateFields) out.push(`        ${f.name}: ${f.type}`);
      out.push('    END');
    }
    for (const err of errors) out.push(`    ERROR ${err.name}()`);
    for (const ev of events) {
      out.push(`    EVENT ${ev.name}(${ev.fields.map((f) => `${f.name}: ${f.type}`).join(', ')})`);
    }
    const qualifyStateFieldsBeg = (expr: string, shadowed: Set<string>): string => {
      const stateNames = stateFields.map((f) => f.name).filter((n) => !shadowed.has(n));
      if (stateNames.length === 0) return expr;
      const pattern = new RegExp(`(?<!\\.)\\b(${stateNames.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'g');
      return expr.replace(pattern, 'self.$1');
    };
    for (const m of methods) {
      const shadowed = new Set<string>([
        ...m.signerParams,
        ...m.params.map((p) => p.name),
      ]);
      const sigParams = [
        ...m.signerParams.map((s) => `${s}: Signer<Address>`),
        ...m.params.map((p) => `${p.name}: ${p.type}`),
      ].join(', ');
      const role = m.isInit ? 'INIT' : 'ENTRY';
      const qualifiedStatements = m.statements.map((st) => {
        const parts = st.split(':');
        if (parts[0] === 'CHECK') {
          return `CHECK:${qualifyStateFieldsBeg(parts[1], shadowed)}:${parts[2]}`;
        }
        if (parts[0] === 'SET') {
          return `SET:${qualifyStateFieldsBeg(parts[1], shadowed)}:${qualifyStateFieldsBeg(parts.slice(2).join(':'), shadowed)}`;
        }
        if (parts[0] === 'EMIT') {
          return `EMIT:${parts[1]}:${qualifyStateFieldsBeg(parts.slice(2).join(':'), shadowed)}`;
        }
        if (parts[0] === 'TOKEN') {
          return `TOKEN:${qualifyStateFieldsBeg(parts[1], shadowed)}:${qualifyStateFieldsBeg(parts.slice(2).join(':'), shadowed)}`;
        }
        return st;
      });
      const touchesState =
        m.isInit ||
        qualifiedStatements.some((s) => s.startsWith('SET:') || /\bself\./.test(s));
      const effs = [
        ...new Set([
          ...(touchesState ? ['state'] : []),
          ...(qualifiedStatements.some((s) => s.startsWith('EMIT:')) ? ['event'] : []),
          ...(qualifiedStatements.some((s) => s.startsWith('TOKEN:')) ? ['token'] : []),
        ]),
      ];
      const effClause = effs.length > 0 ? ` EFFECTS ${effs.join(', ')}` : '';
      out.push(`    ${role} FUNCTION ${m.name}(${sigParams})${effClause}`);
      for (const st of qualifiedStatements) {
        if (st.startsWith('CHECK:')) {
          const [, cond, errName] = st.split(':');
          out.push(`        CHECK ${cond} ELSE FAIL ${errName}()`);
        } else if (st.startsWith('SET:')) {
          const [, lhs, ...rhsParts] = st.split(':');
          out.push(`        SET ${lhs} TO ${rhsParts.join(':')}`);
        } else if (st.startsWith('EMIT:')) {
          const [, evName, ...argParts] = st.split(':');
          out.push(`        EMIT ${evName}(${argParts.join(':')})`);
        } else if (st.startsWith('TOKEN:')) {
          const [, toExpr, ...amtParts] = st.split(':');
          out.push(`        token.transfer(${toExpr}, ${amtParts.join(':')})`);
        }
      }
      out.push('    END');
    }
    out.push('END');
  }

  return {
    migratedSource: out.join('\n').trim() + '\n',
    targetProfile,
    targetHint: 'solana-sbf',
    changes,
    warnings,
  };
}

/**
 * Explicit opt-in migration helper translating obsolete Manifest v0.x syntax constructs
 * (`APP`, `STATE`, `ACTION`, `DEFINE`, `WHEN app.starts`, `USE SOLANA`, `USE WEB`)
 * into canonical Manifest v1.0 (`MODULE` / `module ...;`) and Stage 12 canonical `contract` syntax.
 *
 * NOTE: This helper is NEVER invoked automatically by compilation, linting, or runtime execution.
 * It must be invoked explicitly via `manifest migrate <file>` or the Studio migration action.
 */
export function migrateV0ToV1(
  source: string,
  options: V0MigrationOptions = {}
): V0MigrationResult {
  const targetProfile: SyntaxProfile = options.targetProfile || 'beginner';
  const lines = source.split(/\r?\n/);
  const changes: string[] = [];
  const warnings: string[] = [];

  const hasSolanaProgram = /^\s*PROGRAM\s+[A-Za-z_]/m.test(source);
  if (hasSolanaProgram) {
    if (options.convertProgramToContract !== false) {
      return migrateSolanaProgramToContract(source, { targetProfile });
    }
    const kept: string[] = [];
    let removedLegacyWrapper = false;
    for (const line of lines) {
      const t = line.trim();
      if (/^APP\s+/i.test(t) || /^USE\s+SOLANA\b/i.test(t)) {
        removedLegacyWrapper = true;
        changes.push(`Removed legacy v0.x wrapper '${t}'`);
        continue;
      }
      kept.push(line);
    }
    if (!removedLegacyWrapper) {
      warnings.push('File already contains a standalone PROGRAM block without APP/USE SOLANA wrappers.');
    }
    return {
      migratedSource: kept.join('\n').trim() + '\n',
      targetProfile: 'beginner',
      targetHint: 'solana-sbf',
      changes,
      warnings,
    };
  }

  let moduleName = 'migrated_app';
  let hasWebUi = false;
  const requiresCaps = new Set<string>();
  const bodyLines: string[] = [];
  let inLegacyUiBlockDepth = 0;

  const uiBlockOpeners = /^(PAGE|COMPONENT|CONTAINER|CARD|NAV|NAVBAR|HEADER|FOOTER|MODAL|STYLE|CSS|JS|FORM|TABLE|SERVER|ENDPOINT)\b/;
  const oneLineUiWidgets = /^(HEADING|TEXT|BUTTON|INPUT|IMAGE|PROGRESS|BADGE|ICON|SELECT|CHECKBOX|TEXTAREA|OPTION|ROUTE)\b/;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (inLegacyUiBlockDepth > 0) {
      if (uiBlockOpeners.test(trimmed) || /^(IF|WHILE|FOR|REPEAT|FUNCTION|WHEN)\b/.test(trimmed)) {
        inLegacyUiBlockDepth++;
      } else if (trimmed === 'END') {
        inLegacyUiBlockDepth--;
      }
      continue;
    }

    const appMatch = trimmed.match(/^APP\s+"([^"]+)"$/);
    if (appMatch) {
      moduleName = sanitizeModuleName(appMatch[1]);
      changes.push(`Replaced 'APP "${appMatch[1]}"' with canonical module '${moduleName}'`);
      continue;
    }

    if (/^USE\s+WEB\b/i.test(trimmed)) {
      hasWebUi = true;
      changes.push("Removed 'USE WEB' (use 'REQUIRES [dom]' or web-js target instead)");
      requiresCaps.add('console');
      continue;
    }

    const useMatch = trimmed.match(/^USE\s+([A-Za-z0-9_.]+)$/);
    if (useMatch) {
      const cap = useMatch[1].toLowerCase();
      if (cap !== 'solana') {
        requiresCaps.add(cap);
        changes.push(`Converted 'USE ${useMatch[1]}' -> 'REQUIRES ${cap}'`);
      }
      continue;
    }

    if (uiBlockOpeners.test(trimmed)) {
      hasWebUi = true;
      inLegacyUiBlockDepth = 1;
      warnings.push(
        `Removed declarative v0.x UI block '${trimmed}'; rewrite DOM rendering using canonical v1 functions returning/printing HTML or web-js exports.`
      );
      continue;
    }

    if (oneLineUiWidgets.test(trimmed)) {
      hasWebUi = true;
      warnings.push(`Removed legacy UI widget statement '${trimmed}'; use explicit DOM/HTML builders instead.`);
      continue;
    }

    if (/^WHEN\s+app\.starts$/i.test(trimmed)) {
      changes.push("Converted 'WHEN app.starts ... END' -> 'FUNCTION main() -> Void EFFECTS console ... END'");
      bodyLines.push('FUNCTION main() -> Void EFFECTS console');
      continue;
    }

    if (/^WHEN\s+(?:CLICK|SUBMIT|CHANGE)\b/i.test(trimmed)) {
      hasWebUi = true;
      inLegacyUiBlockDepth = 1;
      warnings.push(`Removed legacy UI event hook '${trimmed}'.`);
      continue;
    }

    const stateMatch = rawLine.match(/^(\s*)STATE\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|TO)\s*(.+)$/);
    if (stateMatch) {
      changes.push(`Converted 'STATE ${stateMatch[2]}' -> 'LET MUTABLE ${stateMatch[2]}'`);
      bodyLines.push(`${stateMatch[1]}LET MUTABLE ${stateMatch[2]} = ${stateMatch[3]}`);
      continue;
    }

    const defineMatch = rawLine.match(/^(\s*)(?:DEFINE(?:\s+FUNCTION)?|ACTION)\s+([A-Za-z_][A-Za-z0-9_]*)(.*)$/);
    if (defineMatch) {
      const indent = defineMatch[1];
      const fnName = defineMatch[2];
      const rest = defineMatch[3].trim();
      if (rest.startsWith('(')) {
        bodyLines.push(`${indent}FUNCTION ${fnName}${rest}`);
      } else if (rest) {
        const params = rest.split(/\s+/).filter(Boolean).join(': Any, ');
        bodyLines.push(`${indent}FUNCTION ${fnName}(${params ? `${params}: Any` : ''})`);
      } else {
        bodyLines.push(`${indent}FUNCTION ${fnName}()`);
      }
      changes.push(`Converted legacy '${fnName}' routine header -> 'FUNCTION ${fnName}(...)'`);
      continue;
    }

    if (/^\s*SHOW\b/.test(rawLine)) {
      requiresCaps.add('console');
    }

    bodyLines.push(rawLine);
  }

  const outLines: string[] = [];
  if (targetProfile === 'professional') {
    outLines.push(`module ${moduleName};`);
    if (requiresCaps.size > 0) {
      outLines.push(`requires [${Array.from(requiresCaps).join(', ')}];`);
    }
    warnings.push(
      'Review generated Beginner statements (LET MUTABLE / FUNCTION ... END / SHOW) or format via rust/formatter if targeting full Professional brace syntax.'
    );
  } else {
    outLines.push(`MODULE ${moduleName}`);
    if (requiresCaps.size > 0) {
      outLines.push(`REQUIRES ${Array.from(requiresCaps).join(', ')}`);
    }
  }
  outLines.push('');
  outLines.push(...bodyLines);

  const migratedSource = outLines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  return {
    migratedSource,
    targetProfile,
    targetHint: hasWebUi ? 'web-js' : 'mvm',
    changes,
    warnings,
  };
}
