import {
  AssignTarget,
  ContractDecl,
  ContractFnRole,
  ContractMethodDecl,
  FnDecl,
  MatchPattern,
  SemanticExpr,
  SemanticModule,
  SemanticStmt,
  SourceSpan,
} from '../core/ast-v2.ts';
import {
  formatSemanticType,
  FunctionSignature,
  lookupStdIntrinsic,
  resolveTypeNode,
  SemanticDiagnostic,
  SemanticType,
  substituteTypeParams,
  T_ADDRESS,
  T_ANY,
  T_BOOL,
  T_F64,
  T_I64,
  T_SIGNER,
  T_STR,
  T_VOID,
  typesCompatible,
} from './types.ts';

interface SymbolEntry {
  name: string;
  type: SemanticType;
  mutable: boolean;
  isConst: boolean;
  span: SourceSpan;
}

export interface ContractStateFieldInfo {
  name: string;
  type: SemanticType;
  span: SourceSpan;
}

export interface ContractErrorInfo {
  name: string;
  fields: Array<{ name: string; type: SemanticType }>;
  span: SourceSpan;
}

export interface ContractEventInfo {
  name: string;
  fields: Array<{ name: string; type: SemanticType }>;
  span: SourceSpan;
}

export interface ContractMethodInfo {
  name: string;
  role: ContractFnRole;
  isPayable: boolean;
  signature: FunctionSignature;
  mutatesState: boolean;
}

export interface ContractCheckInfo {
  name: string;
  exported: boolean;
  stateFields: ContractStateFieldInfo[];
  errors: Map<string, ContractErrorInfo>;
  events: Map<string, ContractEventInfo>;
  methods: Map<string, ContractMethodInfo>;
  span: SourceSpan;
}

interface ContractCheckContext {
  contract: ContractCheckInfo;
  method: ContractMethodInfo;
  selfType: SemanticType;
}

export interface TypeCheckResult {
  valid: boolean;
  diagnostics: SemanticDiagnostic[];
  structs: Map<string, SemanticType>;
  enums: Map<string, SemanticType>;
  functions: Map<string, FunctionSignature>;
  contracts: Map<string, ContractCheckInfo>;
  exprTypes: WeakMap<SemanticExpr, SemanticType>;
}

export class TypeChecker {
  private diagnostics: SemanticDiagnostic[] = [];
  private structs = new Map<string, SemanticType>();
  private enums = new Map<string, SemanticType>();
  private functions = new Map<string, FunctionSignature>();
  private contracts = new Map<string, ContractCheckInfo>();
  private exprTypes = new WeakMap<SemanticExpr, SemanticType>();

  public check(module: SemanticModule): TypeCheckResult {
    this.diagnostics = [];
    this.structs.clear();
    this.enums.clear();
    this.functions.clear();
    this.contracts.clear();

    // Built-in Result<T, E> enum template
    this.enums.set('Result', {
      kind: 'enum',
      name: 'Result',
      typeArgs: [
        { kind: 'type_param', name: 'T' },
        { kind: 'type_param', name: 'E' },
      ],
      variants: [
        { name: 'Ok', tag: 0, payload: [{ kind: 'type_param', name: 'T' }] },
        { name: 'Err', tag: 1, payload: [{ kind: 'type_param', name: 'E' }] },
      ],
    });

    // 1. Register struct headers first (allowing nested struct references)
    for (const st of module.structs) {
      if (this.structs.has(st.name)) {
        this.error('E_DUPLICATE_STRUCT', `Duplicate struct declaration '${st.name}'`, st.span);
      }
      this.structs.set(st.name, {
        kind: 'struct',
        name: st.name,
        typeArgs: st.typeParams.map((tp) => ({ kind: 'type_param', name: tp })),
        fields: [],
      });
    }

    // 1.5. Reject traits explicitly with E_UNSUPPORTED_FEATURE (neither MIR/bytecode nor MVM supports trait dispatch yet)
    if (module.traits && module.traits.length > 0) {
      for (const tr of module.traits) {
        this.error(
          'E_UNSUPPORTED_FEATURE',
          `Unsupported feature: 'trait' / 'TRAIT' declaration ('${tr.name}') is not supported in Manifest v1.0 (${module.profile} profile).`,
          tr.span,
          'Define a struct with typed fields and standalone functions instead.'
        );
      }
    }

    // 2. Register enum headers
    for (const en of module.enums) {
      if (this.enums.has(en.name)) {
        this.error('E_DUPLICATE_ENUM', `Duplicate enum declaration '${en.name}'`, en.span);
      }
      this.enums.set(en.name, {
        kind: 'enum',
        name: en.name,
        typeArgs: en.typeParams.map((tp) => ({ kind: 'type_param', name: tp })),
        variants: [],
      });
    }

    // 3. Populate struct fields
    for (const st of module.structs) {
      const tpSet = new Set(st.typeParams);
      const seenFields = new Set<string>();
      const fields = st.fields.map((f) => {
        if (seenFields.has(f.name)) {
          this.error('E_DUPLICATE_FIELD', `Duplicate field '${f.name}' in struct '${st.name}'`, f.span);
        }
        seenFields.add(f.name);
        return {
          name: f.name,
          type: resolveTypeNode(f.type, this.structs, this.enums, tpSet, this.diagnostics),
        };
      });
      this.structs.set(st.name, {
        kind: 'struct',
        name: st.name,
        typeArgs: st.typeParams.map((tp) => ({ kind: 'type_param', name: tp })),
        fields,
      });
    }

    // 4. Populate enum variants
    for (const en of module.enums) {
      const tpSet = new Set(en.typeParams);
      const variants = en.variants.map((v, idx) => ({
        name: v.name,
        tag: idx,
        payload: v.payloadTypes.map((pt) =>
          resolveTypeNode(pt, this.structs, this.enums, tpSet, this.diagnostics)
        ),
      }));
      this.enums.set(en.name, {
        kind: 'enum',
        name: en.name,
        typeArgs: en.typeParams.map((tp) => ({ kind: 'type_param', name: tp })),
        variants,
      });
    }

    // 5. Register function signatures
    for (const fn of module.functions) {
      if (this.functions.has(fn.name)) {
        this.error('E_DUPLICATE_FN', `Duplicate function '${fn.name}'`, fn.span);
      }
      const tpSet = new Set(fn.typeParams);
      const params = fn.params.map((p) => {
        const resolved = resolveTypeNode(p.type, this.structs, this.enums, tpSet, this.diagnostics);
        if (p.isSigner && resolved.kind !== 'address' && resolved.kind !== 'signer' && resolved.kind !== 'any') {
          this.error(
            'E_SIGNER_NOT_ADDRESS',
            `Signer parameter '${p.name}' must have type 'Address', found '${formatSemanticType(resolved)}'`,
            p.span
          );
        }
        return {
          name: p.name,
          type: p.isSigner ? T_SIGNER : resolved,
          ...(p.isSigner ? { isSigner: true } : {}),
        };
      });
      const returnType = resolveTypeNode(
        fn.returnType,
        this.structs,
        this.enums,
        tpSet,
        this.diagnostics
      );
      this.functions.set(fn.name, {
        name: fn.name,
        moduleName: module.moduleName,
        exported: fn.exported,
        isAsync: fn.isAsync,
        typeParams: fn.typeParams,
        params,
        returnType,
        declaredEffects: fn.effects,
        hasExplicitEffects: fn.hasExplicitEffects,
        span: fn.span,
      });
    }

    // 5.5. Register contract declarations (persistent state, errors, events, methods)
    const contractSelfTypes = new Map<string, SemanticType>();
    for (const c of module.contracts || []) {
      if (this.contracts.has(c.name)) {
        this.error('E_DUPLICATE_CONTRACT', `Duplicate contract declaration '${c.name}'`, c.span);
      }
      if (c.duplicateStateBlock) {
        this.error(
          'E_MULTIPLE_STATE_BLOCKS',
          `Contract '${c.name}' may declare at most one persistent 'state' block`,
          c.span
        );
      }

      const seenState = new Set<string>();
      const stateFields: ContractStateFieldInfo[] = [];
      for (const f of c.stateFields) {
        if (seenState.has(f.name)) {
          this.error('E_DUPLICATE_FIELD', `Duplicate state field '${f.name}' in contract '${c.name}'`, f.span);
        }
        seenState.add(f.name);
        const fType = resolveTypeNode(f.type, this.structs, this.enums, new Set(), this.diagnostics, true);
        stateFields.push({ name: f.name, type: fType, span: f.span });
      }

      const selfType: SemanticType = {
        kind: 'struct',
        name: c.name,
        typeArgs: [],
        fields: stateFields.map((sf) => ({ name: sf.name, type: sf.type })),
      };
      contractSelfTypes.set(c.name, selfType);

      const errorsMap = new Map<string, ContractErrorInfo>();
      for (const err of c.errors) {
        if (errorsMap.has(err.name)) {
          this.error('E_DUPLICATE_ERROR', `Duplicate error '${err.name}' in contract '${c.name}'`, err.span);
        }
        const fields = err.fields.map((ef) => ({
          name: ef.name,
          type: resolveTypeNode(ef.type, this.structs, this.enums, new Set(), this.diagnostics),
        }));
        errorsMap.set(err.name, { name: err.name, fields, span: err.span });
      }

      const eventsMap = new Map<string, ContractEventInfo>();
      for (const ev of c.events) {
        if (eventsMap.has(ev.name)) {
          this.error('E_DUPLICATE_EVENT', `Duplicate event '${ev.name}' in contract '${c.name}'`, ev.span);
        }
        const fields = ev.fields.map((ef) => ({
          name: ef.name,
          type: resolveTypeNode(ef.type, this.structs, this.enums, new Set(), this.diagnostics),
        }));
        eventsMap.set(ev.name, { name: ev.name, fields, span: ev.span });
      }

      const methodsMap = new Map<string, ContractMethodInfo>();
      let initCount = 0;
      for (const m of c.methods) {
        if (methodsMap.has(m.name)) {
          this.error('E_DUPLICATE_FN', `Duplicate method '${m.name}' in contract '${c.name}'`, m.span);
        }
        if (m.role === 'init') {
          initCount++;
          if (initCount > 1) {
            this.error('E_MULTIPLE_INIT', `Contract '${c.name}' may declare at most one 'init fn'`, m.span);
          }
        }
        if (m.role === 'view' && m.isPayable) {
          this.error('E_VIEW_MUTATION', `Read-only 'view fn ${m.name}' cannot be declared 'payable'`, m.span);
        }
        const tpSet = new Set(m.typeParams);
        const params = m.params.map((p) => {
          const resolved = resolveTypeNode(p.type, this.structs, this.enums, tpSet, this.diagnostics);
          if (p.isSigner && resolved.kind !== 'address' && resolved.kind !== 'signer' && resolved.kind !== 'any') {
            this.error(
              'E_SIGNER_NOT_ADDRESS',
              `Signer parameter '${p.name}' in '${c.name}.${m.name}' must have type 'Address', found '${formatSemanticType(resolved)}'`,
              p.span
            );
          }
          return {
            name: p.name,
            type: p.isSigner ? T_SIGNER : resolved,
            ...(p.isSigner ? { isSigner: true } : {}),
          };
        });
        const returnType = resolveTypeNode(m.returnType, this.structs, this.enums, tpSet, this.diagnostics);
        const sig: FunctionSignature = {
          name: m.name,
          moduleName: module.moduleName,
          exported: m.role !== 'helper',
          isAsync: m.isAsync,
          role: m.role,
          isPayable: m.isPayable,
          typeParams: m.typeParams,
          params,
          returnType,
          declaredEffects: m.effects,
          hasExplicitEffects: m.hasExplicitEffects,
          span: m.span,
        };
        const directMut = stmtsMutateContractState(m.body);
        methodsMap.set(m.name, {
          name: m.name,
          role: m.role,
          isPayable: m.isPayable,
          signature: sig,
          mutatesState: directMut,
        });
        this.functions.set(`${c.name}.${m.name}`, sig);
      }

      // Compute transitive mutation status across contract methods
      let mutChanged = true;
      while (mutChanged) {
        mutChanged = false;
        for (const m of c.methods) {
          const info = methodsMap.get(m.name)!;
          if (info.mutatesState) continue;
          const callees = collectStmtsContractCallees(m.body);
          for (const calleeName of callees) {
            const target = methodsMap.get(calleeName);
            if (target && (target.mutatesState || target.role === 'entry' || target.role === 'init')) {
              info.mutatesState = true;
              mutChanged = true;
              break;
            }
          }
        }
      }

      this.contracts.set(c.name, {
        name: c.name,
        exported: c.exported,
        stateFields,
        errors: errorsMap,
        events: eventsMap,
        methods: methodsMap,
        span: c.span,
      });
    }

    // 6. Check module constants & top-level statements in the shared root module environment
    const rootScope = new Map<string, SymbolEntry>();
    for (const c of module.constants) {
      const initType = this.inferExpr(c.init, [rootScope], new Set());
      const annotated =
        c.typeAnnotation.kind === 'InferredType'
          ? initType
          : resolveTypeNode(c.typeAnnotation, this.structs, this.enums, new Set(), this.diagnostics);
      if (!typesCompatible(annotated, initType)) {
        this.error(
          'E_CONST_TYPE_MISMATCH',
          `Constant '${c.name}' declared as '${formatSemanticType(annotated)}', got '${formatSemanticType(initType)}'`,
          c.span
        );
      }
      if (rootScope.has(c.name)) {
        this.error('E_REDECLARATION', `Constant '${c.name}' is already declared in this module`, c.span);
      }
      rootScope.set(c.name, {
        name: c.name,
        type: annotated,
        mutable: false,
        isConst: true,
        span: c.span,
      });
    }

    for (const stmt of module.topLevelStmts) {
      this.checkStmt(stmt, [rootScope], rootScope, T_ANY, 0, false, new Set());
    }

    // Ensure any module-level globals not represented in topLevelStmts are still bound in rootScope
    for (const gv of module.globals) {
      if (!rootScope.has(gv.name)) {
        const initType = this.inferExpr(gv.init, [rootScope], new Set());
        const targetType =
          gv.typeAnnotation.kind === 'InferredType'
            ? initType
            : resolveTypeNode(gv.typeAnnotation, this.structs, this.enums, new Set(), this.diagnostics);
        if (!typesCompatible(targetType, initType)) {
          this.error(
            'E_TYPE_MISMATCH',
            `Cannot assign value of type '${formatSemanticType(initType)}' to '${gv.name}' of type '${formatSemanticType(targetType)}'`,
            gv.span
          );
        }
        rootScope.set(gv.name, {
          name: gv.name,
          type: targetType,
          mutable: true,
          isConst: false,
          span: gv.span,
        });
      }
    }

    // 7. Check each function body against the module root environment
    for (const fn of module.functions) {
      this.checkFunction(fn, rootScope);
    }

    // 8. Check contract state default initializers and contract method bodies
    for (const c of module.contracts || []) {
      const info = this.contracts.get(c.name)!;
      const selfType = contractSelfTypes.get(c.name)!;
      for (const sf of c.stateFields) {
        if (sf.init) {
          const sfInfo = info.stateFields.find((x) => x.name === sf.name);
          const initType = this.inferExpr(sf.init, [rootScope], new Set());
          if (sfInfo && !typesCompatible(sfInfo.type, initType)) {
            this.error(
              'E_TYPE_MISMATCH',
              `Default initializer for state field '${c.name}.${sf.name}' expects '${formatSemanticType(sfInfo.type)}', got '${formatSemanticType(initType)}'`,
              sf.span
            );
          }
        }
      }
      for (const m of c.methods) {
        const mInfo = info.methods.get(m.name)!;
        this.checkContractMethod(c, info, m, mInfo, selfType, rootScope);
      }
    }

    return {
      valid: !this.diagnostics.some((d) => d.severity === 'error'),
      diagnostics: this.diagnostics,
      structs: this.structs,
      enums: this.enums,
      functions: this.functions,
      contracts: this.contracts,
      exprTypes: this.exprTypes,
    };
  }

  private checkContractMethod(
    _contractDecl: ContractDecl,
    contractInfo: ContractCheckInfo,
    method: ContractMethodDecl,
    methodInfo: ContractMethodInfo,
    selfType: SemanticType,
    moduleScope: Map<string, SymbolEntry>
  ): void {
    const fnScope = new Map<string, SymbolEntry>();
    const tpSet = new Set(method.typeParams);
    const sig = methodInfo.signature;

    fnScope.set('self', {
      name: 'self',
      type: selfType,
      mutable: method.role !== 'view',
      isConst: false,
      span: method.span,
    });

    for (let i = 0; i < method.params.length; i++) {
      const p = method.params[i];
      if (fnScope.has(p.name)) {
        this.error('E_DUPLICATE_PARAM', `Duplicate parameter '${p.name}' in '${contractInfo.name}.${method.name}'`, p.span);
      }
      fnScope.set(p.name, {
        name: p.name,
        type: sig.params[i].type,
        mutable: false,
        isConst: false,
        span: p.span,
      });
    }

    const ctx: ContractCheckContext = {
      contract: contractInfo,
      method: methodInfo,
      selfType,
    };

    const definitelyReturns = this.checkBlock(
      method.body,
      [moduleScope, fnScope],
      sig.returnType,
      0,
      method.isAsync,
      tpSet,
      ctx
    );

    if (
      sig.returnType.kind !== 'void' &&
      sig.returnType.kind !== 'any' &&
      !definitelyReturns
    ) {
      this.error(
        'E_MISSING_RETURN',
        `Contract method '${contractInfo.name}.${method.name}' must return a value of type '${formatSemanticType(sig.returnType)}' on all control-flow paths`,
        method.span
      );
    }
  }

  private checkFunction(fn: FnDecl, moduleScope: Map<string, SymbolEntry>): void {
    const sig = this.functions.get(fn.name)!;
    const fnScope = new Map<string, SymbolEntry>();
    const tpSet = new Set(fn.typeParams);

    for (let i = 0; i < fn.params.length; i++) {
      const p = fn.params[i];
      if (fnScope.has(p.name)) {
        this.error('E_DUPLICATE_PARAM', `Duplicate parameter '${p.name}' in '${fn.name}'`, p.span);
      }
      fnScope.set(p.name, {
        name: p.name,
        type: sig.params[i].type,
        mutable: false,
        isConst: false,
        span: p.span,
      });
    }

    const definitelyReturns = this.checkBlock(
      fn.body,
      [moduleScope, fnScope],
      sig.returnType,
      0,
      fn.isAsync,
      tpSet
    );

    if (
      sig.returnType.kind !== 'void' &&
      sig.returnType.kind !== 'any' &&
      !definitelyReturns
    ) {
      this.error(
        'E_MISSING_RETURN',
        `Function '${fn.name}' must return a value of type '${formatSemanticType(sig.returnType)}' on all control-flow paths`,
        fn.span
      );
    }
  }

  private checkBlock(
    stmts: SemanticStmt[],
    scopes: Array<Map<string, SymbolEntry>>,
    expectedReturn: SemanticType,
    loopDepth: number,
    inAsync: boolean,
    typeParams: Set<string>,
    contractCtx?: ContractCheckContext
  ): boolean {
    const localScope = new Map<string, SymbolEntry>();
    const nextScopes = [...scopes, localScope];
    let returned = false;

    for (const stmt of stmts) {
      const stmtReturns = this.checkStmt(
        stmt,
        nextScopes,
        localScope,
        expectedReturn,
        loopDepth,
        inAsync,
        typeParams,
        contractCtx
      );
      if (stmtReturns) returned = true;
    }

    return returned;
  }

  private checkStmt(
    stmt: SemanticStmt,
    scopes: Array<Map<string, SymbolEntry>>,
    currentScope: Map<string, SymbolEntry>,
    expectedReturn: SemanticType,
    loopDepth: number,
    inAsync: boolean,
    typeParams: Set<string>,
    contractCtx?: ContractCheckContext
  ): boolean {
    switch (stmt.kind) {
      case 'VarStmt': {
        const d = stmt.decl;
        const initType = this.inferExpr(d.init, scopes, typeParams, inAsync, contractCtx);
        const targetType =
          d.typeAnnotation.kind === 'InferredType'
            ? initType
            : resolveTypeNode(
                d.typeAnnotation,
                this.structs,
                this.enums,
                typeParams,
                this.diagnostics
              );

        if (!typesCompatible(targetType, initType)) {
          this.error(
            'E_TYPE_MISMATCH',
            `Cannot assign value of type '${formatSemanticType(initType)}' to '${d.name}' of type '${formatSemanticType(targetType)}'`,
            d.span
          );
        }

        if (currentScope.has(d.name)) {
          this.error('E_REDECLARATION', `Variable '${d.name}' is already declared in this scope`, d.span);
        }

        // Module-level `let` / `LET` declarations are mutable module environment bindings;
        // local `let` bindings inside functions or nested blocks preserve explicit mutability (`let mut` / `MUTABLE`).
        const isModuleRootBinding = scopes.length === 1;
        currentScope.set(d.name, {
          name: d.name,
          type: targetType,
          mutable: isModuleRootBinding ? true : d.mutable,
          isConst: false,
          span: d.span,
        });
        return false;
      }

      case 'ConstStmt': {
        const d = stmt.decl;
        const initType = this.inferExpr(d.init, scopes, typeParams, inAsync, contractCtx);
        const targetType =
          d.typeAnnotation.kind === 'InferredType'
            ? initType
            : resolveTypeNode(
                d.typeAnnotation,
                this.structs,
                this.enums,
                typeParams,
                this.diagnostics
              );

        if (!typesCompatible(targetType, initType)) {
          this.error(
            'E_CONST_TYPE_MISMATCH',
            `Constant '${d.name}' expects '${formatSemanticType(targetType)}', got '${formatSemanticType(initType)}'`,
            d.span
          );
        }

        currentScope.set(d.name, {
          name: d.name,
          type: targetType,
          mutable: false,
          isConst: true,
          span: d.span,
        });
        return false;
      }

      case 'AssignStmt': {
        const valType = this.inferExpr(stmt.value, scopes, typeParams, inAsync, contractCtx);
        this.checkAssignTarget(stmt.target, valType, scopes, currentScope, typeParams, inAsync, contractCtx);
        return false;
      }

      case 'ExprStmt': {
        this.inferExpr(stmt.expr, scopes, typeParams, inAsync, contractCtx);
        return false;
      }

      case 'IfStmt': {
        const condType = this.inferExpr(stmt.condition, scopes, typeParams, inAsync, contractCtx);
        if (!typesCompatible(T_BOOL, condType)) {
          this.error(
            'E_COND_NOT_BOOL',
            `'if' condition must have type 'bool', found '${formatSemanticType(condType)}'`,
            stmt.condition.span
          );
        }
        const thenRet = this.checkBlock(
          stmt.thenBranch,
          scopes,
          expectedReturn,
          loopDepth,
          inAsync,
          typeParams,
          contractCtx
        );
        const elseRet =
          stmt.elseBranch.length > 0 &&
          this.checkBlock(
            stmt.elseBranch,
            scopes,
            expectedReturn,
            loopDepth,
            inAsync,
            typeParams,
            contractCtx
          );
        return Boolean(thenRet && elseRet);
      }

      case 'WhileStmt': {
        const condType = this.inferExpr(stmt.condition, scopes, typeParams, inAsync, contractCtx);
        if (!typesCompatible(T_BOOL, condType)) {
          this.error(
            'E_COND_NOT_BOOL',
            `'while' condition must have type 'bool', found '${formatSemanticType(condType)}'`,
            stmt.condition.span
          );
        }
        this.checkBlock(stmt.body, scopes, expectedReturn, loopDepth + 1, inAsync, typeParams, contractCtx);
        return false;
      }

      case 'ForInStmt': {
        const iterType = this.inferExpr(stmt.iterable, scopes, typeParams, inAsync, contractCtx);
        let elemType: SemanticType = T_ANY;
        if (iterType.kind === 'array') {
          elemType = iterType.element;
        } else if (iterType.kind !== 'any') {
          this.error(
            'E_NOT_ITERABLE',
            `Cannot iterate over value of type '${formatSemanticType(iterType)}' (expected Array<T>)`,
            stmt.iterable.span
          );
        }
        const loopScope = new Map<string, SymbolEntry>();
        loopScope.set(stmt.itemName, {
          name: stmt.itemName,
          type: elemType,
          mutable: false,
          isConst: false,
          span: stmt.span,
        });
        this.checkBlock(
          stmt.body,
          [...scopes, loopScope],
          expectedReturn,
          loopDepth + 1,
          inAsync,
          typeParams,
          contractCtx
        );
        return false;
      }

      case 'RepeatStmt': {
        const countType = this.inferExpr(stmt.count, scopes, typeParams, inAsync, contractCtx);
        if (!typesCompatible(T_I64, countType)) {
          this.error(
            'E_REPEAT_COUNT_TYPE',
            `Repeat count must be 'i64', found '${formatSemanticType(countType)}'`,
            stmt.count.span
          );
        }
        this.checkBlock(stmt.body, scopes, expectedReturn, loopDepth + 1, inAsync, typeParams, contractCtx);
        return false;
      }

      case 'BreakStmt': {
        if (loopDepth === 0) {
          this.error('E_BREAK_OUTSIDE_LOOP', `'break' cannot be used outside of a loop`, stmt.span);
        }
        return false;
      }

      case 'ContinueStmt': {
        if (loopDepth === 0) {
          this.error(
            'E_CONTINUE_OUTSIDE_LOOP',
            `'continue' cannot be used outside of a loop`,
            stmt.span
          );
        }
        return false;
      }

      case 'ReturnStmt': {
        if (!stmt.value) {
          if (!typesCompatible(expectedReturn, T_VOID)) {
            this.error(
              'E_RETURN_TYPE_MISMATCH',
              `Expected return value of type '${formatSemanticType(expectedReturn)}', found empty return`,
              stmt.span
            );
          }
          return true;
        }
        const valType = this.inferExpr(stmt.value, scopes, typeParams, inAsync, contractCtx);
        if (!typesCompatible(expectedReturn, valType)) {
          this.error(
            'E_RETURN_TYPE_MISMATCH',
            `Return type mismatch: expected '${formatSemanticType(expectedReturn)}', got '${formatSemanticType(valType)}'`,
            stmt.span
          );
        }
        return true;
      }

      case 'MatchStmt': {
        const subjType = this.inferExpr(stmt.subject, scopes, typeParams, inAsync, contractCtx);
        let hasWildcard = false;
        const coveredVariants = new Set<string>();
        let allArmsReturn = stmt.arms.length > 0;

        for (const arm of stmt.arms) {
          const armScope = new Map<string, SymbolEntry>();
          this.bindPattern(arm.pattern, subjType, armScope, coveredVariants);
          if (arm.pattern.kind === 'WildcardPattern') hasWildcard = true;

          const armRet = this.checkBlock(
            arm.body,
            [...scopes, armScope],
            expectedReturn,
            loopDepth,
            inAsync,
            typeParams,
            contractCtx
          );
          if (!armRet) allArmsReturn = false;
        }

        if (subjType.kind === 'enum' && !hasWildcard) {
          const missing = subjType.variants
            .map((v) => v.name)
            .filter((vn) => !coveredVariants.has(vn));
          if (missing.length > 0) {
            this.error(
              'E_NON_EXHAUSTIVE_MATCH',
              `Non-exhaustive match on '${subjType.name}': missing variant(s) ${missing.join(', ')}`,
              stmt.span,
              `Add match arms for ${missing.join(', ')} or a wildcard '_' / 'ELSE' branch.`
            );
          }
        } else if (subjType.kind === 'result' && !hasWildcard) {
          const missing = ['Ok', 'Err'].filter((vn) => !coveredVariants.has(vn));
          if (missing.length > 0) {
            this.error(
              'E_NON_EXHAUSTIVE_MATCH',
              `Non-exhaustive match on '${formatSemanticType(subjType)}': missing variant(s) ${missing.join(', ')}`,
              stmt.span,
              `Add match arms for ${missing.join(', ')} or a wildcard '_' / 'ELSE' branch.`
            );
          }
        } else if (
          subjType.kind !== 'enum' &&
          subjType.kind !== 'result' &&
          subjType.kind !== 'any' &&
          !hasWildcard
        ) {
          this.error(
            'E_NON_EXHAUSTIVE_MATCH',
            `Match on '${formatSemanticType(subjType)}' requires a wildcard '_' / 'ELSE' fallback arm`,
            stmt.span
          );
        }

        return (
          allArmsReturn &&
          (hasWildcard || subjType.kind === 'enum' || subjType.kind === 'result')
        );
      }

      case 'TryStmt': {
        this.error(
          'E_UNSUPPORTED_FEATURE',
          `Unsupported feature: 'try / catch' / 'TRY / IF FAILED' statements are not supported in the Manifest v1.0 runtime pipeline.`,
          stmt.span,
          `Replace 'try / catch' with a function returning 'Result<T, str>' and handle errors with 'match' or '?'.`
        );
        this.checkBlock(stmt.tryBody, scopes, expectedReturn, loopDepth, inAsync, typeParams, contractCtx);
        const catchScope = new Map<string, SymbolEntry>();
        if (stmt.errBinding) {
          catchScope.set(stmt.errBinding, {
            name: stmt.errBinding,
            type: T_STR,
            mutable: false,
            isConst: false,
            span: stmt.span,
          });
        }
        this.checkBlock(
          stmt.catchBody,
          [...scopes, catchScope],
          expectedReturn,
          loopDepth,
          inAsync,
          typeParams,
          contractCtx
        );
        return false;
      }

      case 'EmitStmt': {
        const argTypes = stmt.args.map((a) => this.inferExpr(a, scopes, typeParams, inAsync, contractCtx));
        if (!contractCtx) {
          this.error('E_EMIT_OUTSIDE_CONTRACT', `'emit ${stmt.eventName}' can only be used inside a contract method`, stmt.span);
          return false;
        }
        if (contractCtx.method.role === 'view') {
          this.error('E_VIEW_MUTATION', `Read-only 'view fn ${contractCtx.method.name}' cannot emit event '${stmt.eventName}'`, stmt.span);
        }
        const ev = contractCtx.contract.events.get(stmt.eventName);
        if (!ev) {
          this.error('E_UNKNOWN_EVENT', `Unknown event '${stmt.eventName}' in contract '${contractCtx.contract.name}'`, stmt.span);
          return false;
        }
        if (argTypes.length !== ev.fields.length) {
          this.error(
            'E_EVENT_ARG_MISMATCH',
            `Event '${ev.name}' expects ${ev.fields.length} argument(s), got ${argTypes.length}`,
            stmt.span
          );
          return false;
        }
        for (let i = 0; i < ev.fields.length; i++) {
          if (!typesCompatible(ev.fields[i].type, argTypes[i])) {
            this.error(
              'E_EVENT_ARG_MISMATCH',
              `Event '${ev.name}' field '${ev.fields[i].name}' expects '${formatSemanticType(ev.fields[i].type)}', got '${formatSemanticType(argTypes[i])}'`,
              stmt.args[i].span
            );
          }
        }
        return false;
      }

      case 'CheckFailStmt': {
        const condType = this.inferExpr(stmt.condition, scopes, typeParams, inAsync, contractCtx);
        if (!typesCompatible(T_BOOL, condType)) {
          this.error(
            'E_CHECK_CONDITION_TYPE',
            `'check' condition must have type 'bool', found '${formatSemanticType(condType)}'`,
            stmt.condition.span
          );
        }
        const argTypes = stmt.args.map((a) => this.inferExpr(a, scopes, typeParams, inAsync, contractCtx));
        if (stmt.errorName !== '__MessageError' && contractCtx) {
          const errDecl = contractCtx.contract.errors.get(stmt.errorName);
          if (!errDecl) {
            this.error(
              'E_UNKNOWN_ERROR',
              `Unknown error '${stmt.errorName}' in contract '${contractCtx.contract.name}'`,
              stmt.span
            );
          } else {
            if (argTypes.length !== errDecl.fields.length) {
              this.error(
                'E_ERROR_ARG_MISMATCH',
                `Error '${errDecl.name}' expects ${errDecl.fields.length} argument(s), got ${argTypes.length}`,
                stmt.span
              );
            } else {
              for (let i = 0; i < errDecl.fields.length; i++) {
                if (!typesCompatible(errDecl.fields[i].type, argTypes[i])) {
                  this.error(
                    'E_ERROR_ARG_MISMATCH',
                    `Error '${errDecl.name}' field '${errDecl.fields[i].name}' expects '${formatSemanticType(errDecl.fields[i].type)}', got '${formatSemanticType(argTypes[i])}'`,
                    stmt.args[i].span
                  );
                }
              }
            }
          }
        }
        return false;
      }
    }
  }

  private bindPattern(
    pat: MatchPattern,
    subjType: SemanticType,
    armScope: Map<string, SymbolEntry>,
    coveredVariants: Set<string>
  ): void {
    if (pat.kind === 'WildcardPattern') return;
    if (pat.kind === 'LiteralPattern') {
      const litType =
        typeof pat.value === 'number'
          ? pat.isFloat
            ? T_F64
            : T_I64
          : typeof pat.value === 'boolean'
            ? T_BOOL
            : T_STR;
      if (!typesCompatible(subjType, litType)) {
        this.error(
          'E_PATTERN_TYPE_MISMATCH',
          `Pattern literal of type '${formatSemanticType(litType)}' cannot match '${formatSemanticType(subjType)}'`,
          pat.span
        );
      }
      return;
    }

    if (subjType.kind === 'enum') {
      if (pat.enumName && pat.enumName !== subjType.name) {
        this.error(
          'E_PATTERN_ENUM_MISMATCH',
          `Expected variant of enum '${subjType.name}', got '${pat.enumName}'`,
          pat.span
        );
        return;
      }
      const variant = subjType.variants.find((v) => v.name === pat.variantName);
      if (!variant) {
        this.error(
          'E_UNKNOWN_VARIANT',
          `Enum '${subjType.name}' has no variant '${pat.variantName}'`,
          pat.span
        );
        return;
      }
      coveredVariants.add(variant.name);
      if (pat.bindings.length !== variant.payload.length) {
        this.error(
          'E_VARIANT_ARITY',
          `Variant '${subjType.name}::${variant.name}' expects ${variant.payload.length} binding(s), got ${pat.bindings.length}`,
          pat.span
        );
      }
      for (let i = 0; i < pat.bindings.length; i++) {
        armScope.set(pat.bindings[i], {
          name: pat.bindings[i],
          type: variant.payload[i] || T_ANY,
          mutable: false,
          isConst: false,
          span: pat.span,
        });
      }
    } else if (subjType.kind === 'result') {
      const variantName = pat.variantName;
      if (variantName !== 'Ok' && variantName !== 'Err') {
        this.error('E_UNKNOWN_VARIANT', `Result pattern expects Ok(v) or Err(e)`, pat.span);
        return;
      }
      coveredVariants.add(variantName);
      if (pat.bindings[0]) {
        armScope.set(pat.bindings[0], {
          name: pat.bindings[0],
          type: variantName === 'Ok' ? subjType.ok : subjType.err,
          mutable: false,
          isConst: false,
          span: pat.span,
        });
      }
    } else {
      for (const b of pat.bindings) {
        armScope.set(b, {
          name: b,
          type: T_ANY,
          mutable: false,
          isConst: false,
          span: pat.span,
        });
      }
    }
  }

  private checkAssignTarget(
    target: AssignTarget,
    valType: SemanticType,
    scopes: Array<Map<string, SymbolEntry>>,
    currentScope: Map<string, SymbolEntry>,
    typeParams: Set<string>,
    inAsync: boolean,
    contractCtx?: ContractCheckContext
  ): void {
    if (target.kind === 'VarTarget') {
      const sym = this.lookupSymbol(target.name, scopes);
      if (!sym) {
        this.error(
          'E_UNDEFINED_VAR',
          `Cannot assign to undeclared variable '${target.name}'`,
          target.span,
          `Declare it first with 'let mut ${target.name} = ...' or 'MUTABLE ${target.name} = ...'.`
        );
        return;
      }
      if (sym.isConst) {
        this.error(
          'E_ASSIGN_CONST',
          `Cannot reassign constant '${target.name}'`,
          target.span
        );
        return;
      }
      if (!sym.mutable) {
        this.error(
          'E_ASSIGN_IMMUTABLE',
          `Cannot mutate immutable variable '${target.name}'`,
          target.span,
          `Declare '${target.name}' as mutable using 'let mut' (Professional) or 'MUTABLE' (Beginner).`
        );
        return;
      }
      if (!typesCompatible(sym.type, valType)) {
        this.error(
          'E_TYPE_MISMATCH',
          `Cannot assign '${formatSemanticType(valType)}' to '${target.name}' of type '${formatSemanticType(sym.type)}'`,
          target.span
        );
      }
      return;
    }

    if (target.kind === 'FieldTarget') {
      const isSelfWrite = isSelfRootExpr(target.object);
      if (isSelfWrite && contractCtx && contractCtx.method.role === 'view') {
        this.error(
          'E_VIEW_MUTATION',
          `Read-only 'view fn ${contractCtx.method.name}' cannot mutate contract state field '${target.field}'`,
          target.span
        );
      } else if (target.object.kind === 'Identifier') {
        const rootSym = this.lookupSymbol(target.object.name, scopes);
        if (rootSym && !rootSym.mutable) {
          this.error(
            'E_ASSIGN_IMMUTABLE',
            `Cannot mutate field '${target.field}' of immutable binding '${target.object.name}'`,
            target.span
          );
        }
      }
      const objType = this.inferExpr(target.object, scopes, typeParams, inAsync, contractCtx);
      if (objType.kind === 'struct') {
        const f = objType.fields.find((x) => x.name === target.field);
        if (!f) {
          this.error(
            'E_UNKNOWN_FIELD',
            `${isSelfWrite ? `Contract '${objType.name}' has no state field` : `Struct '${objType.name}' has no field`} '${target.field}'`,
            target.span
          );
        } else if (f.type.kind === 'state_map') {
          this.error(
            'E_STATEMAP_REASSIGN',
            `Cannot directly overwrite StateMap field '${objType.name}.${target.field}'; use '.set(key, val)' or '.remove(key)'`,
            target.span
          );
        } else if (!typesCompatible(f.type, valType)) {
          this.error(
            'E_TYPE_MISMATCH',
            `Field '${objType.name}.${target.field}' expects '${formatSemanticType(f.type)}', got '${formatSemanticType(valType)}'`,
            target.span
          );
        }
      }
      return;
    }

    if (target.kind === 'IndexTarget') {
      const isSelfWrite = isSelfRootExpr(target.object);
      if (isSelfWrite && contractCtx && contractCtx.method.role === 'view') {
        this.error(
          'E_VIEW_MUTATION',
          `Read-only 'view fn ${contractCtx.method.name}' cannot mutate contract state`,
          target.span
        );
      } else if (target.object.kind === 'Identifier') {
        const rootSym = this.lookupSymbol(target.object.name, scopes);
        if (rootSym && !rootSym.mutable) {
          this.error(
            'E_ASSIGN_IMMUTABLE',
            `Cannot mutate element of immutable collection '${target.object.name}'`,
            target.span
          );
        }
      }
      const objType = this.inferExpr(target.object, scopes, typeParams, inAsync, contractCtx);
      const idxType = this.inferExpr(target.index, scopes, typeParams, inAsync, contractCtx);
      if (objType.kind === 'array') {
        if (!typesCompatible(T_I64, idxType)) {
          this.error(
            'E_INDEX_TYPE',
            `Array index must be 'i64', got '${formatSemanticType(idxType)}'`,
            target.index.span
          );
        }
        if (!typesCompatible(objType.element, valType)) {
          this.error(
            'E_TYPE_MISMATCH',
            `Array element expects '${formatSemanticType(objType.element)}', got '${formatSemanticType(valType)}'`,
            target.span
          );
        }
      } else if (objType.kind === 'map' || objType.kind === 'state_map') {
        if (!typesCompatible(objType.key, idxType)) {
          this.error(
            'E_KEY_TYPE',
            `Map key expects '${formatSemanticType(objType.key)}', got '${formatSemanticType(idxType)}'`,
            target.index.span
          );
        }
        if (!typesCompatible(objType.value, valType)) {
          this.error(
            'E_TYPE_MISMATCH',
            `Map value expects '${formatSemanticType(objType.value)}', got '${formatSemanticType(valType)}'`,
            target.span
          );
        }
      }
    }
  }

  private inferExpr(
    expr: SemanticExpr,
    scopes: Array<Map<string, SymbolEntry>>,
    typeParams: Set<string>,
    inAsync = false,
    contractCtx?: ContractCheckContext
  ): SemanticType {
    const t = this.inferExprInner(expr, scopes, typeParams, inAsync, contractCtx);
    this.exprTypes.set(expr, t);
    return t;
  }

  private inferExprInner(
    expr: SemanticExpr,
    scopes: Array<Map<string, SymbolEntry>>,
    typeParams: Set<string>,
    inAsync: boolean,
    contractCtx?: ContractCheckContext
  ): SemanticType {
    switch (expr.kind) {
      case 'IntLiteral': {
        const min = -9223372036854775808n;
        const max = 9223372036854775807n;
        if (expr.value < min || expr.value > max) {
          this.error(
            'E_INT_LITERAL_OVERFLOW',
            `Integer literal '${expr.raw}' overflows signed 64-bit integer range (i64)`,
            expr.span
          );
        }
        return T_I64;
      }
      case 'FloatLiteral':
        return T_F64;
      case 'BoolLiteral':
        return T_BOOL;
      case 'StringLiteral':
        return T_STR;

      case 'Identifier': {
        const sym = this.lookupSymbol(expr.name, scopes);
        if (!sym) {
          this.error('E_UNDEFINED_VAR', `Undefined identifier '${expr.name}'`, expr.span);
          return T_ANY;
        }
        return sym.type;
      }

      case 'UnaryExpr': {
        const opType = this.inferExpr(expr.operand, scopes, typeParams, inAsync, contractCtx);
        if (expr.op === '-') {
          if (opType.kind === 'i64' || opType.kind === 'f64' || opType.kind === 'any') {
            return opType;
          }
          this.error(
            'E_UNARY_NEG_TYPE',
            `Unary '-' requires 'i64' or 'f64', found '${formatSemanticType(opType)}'`,
            expr.span
          );
          return T_I64;
        }
        if (expr.op === '!') {
          if (!typesCompatible(T_BOOL, opType)) {
            this.error(
              'E_UNARY_NOT_TYPE',
              `Logical '!' requires 'bool', found '${formatSemanticType(opType)}'`,
              expr.span
            );
          }
          return T_BOOL;
        }
        return T_ANY;
      }

      case 'BinaryExpr': {
        const lt = this.inferExpr(expr.left, scopes, typeParams, inAsync, contractCtx);
        const rt = this.inferExpr(expr.right, scopes, typeParams, inAsync, contractCtx);

        if (expr.op === '&&' || expr.op === '||') {
          if (!typesCompatible(T_BOOL, lt) || !typesCompatible(T_BOOL, rt)) {
            this.error(
              'E_LOGICAL_OP_TYPE',
              `Logical operator '${expr.op}' requires 'bool' operands, got '${formatSemanticType(lt)}' and '${formatSemanticType(rt)}'`,
              expr.span
            );
          }
          return T_BOOL;
        }

        if (expr.op === '==' || expr.op === '!=') {
          if (!typesCompatible(lt, rt) && !typesCompatible(rt, lt)) {
            this.error(
              'E_EQ_TYPE_MISMATCH',
              `Cannot compare '${formatSemanticType(lt)}' and '${formatSemanticType(rt)}' with '${expr.op}'`,
              expr.span
            );
          }
          return T_BOOL;
        }

        if (expr.op === '<' || expr.op === '<=' || expr.op === '>' || expr.op === '>=') {
          if (
            !typesCompatible(lt, rt) ||
            (lt.kind !== 'i64' && lt.kind !== 'f64' && lt.kind !== 'str' && lt.kind !== 'any')
          ) {
            this.error(
              'E_CMP_TYPE_MISMATCH',
              `Ordered comparison '${expr.op}' requires matching 'i64', 'f64', or 'str' operands, got '${formatSemanticType(lt)}' and '${formatSemanticType(rt)}'`,
              expr.span
            );
          }
          return T_BOOL;
        }

        if (expr.op === '+') {
          if (lt.kind === 'str' && rt.kind === 'str') return T_STR;
          if (lt.kind === 'i64' && rt.kind === 'i64') return T_I64;
          if (lt.kind === 'f64' && rt.kind === 'f64') return T_F64;
          if (lt.kind === 'any' || rt.kind === 'any') return lt.kind === 'any' ? rt : lt;
          this.error(
            'E_ARITH_TYPE_MISMATCH',
            `Operator '+' is not defined for '${formatSemanticType(lt)}' and '${formatSemanticType(rt)}' (no implicit type coercion)`,
            expr.span,
            lt.kind === 'str' || rt.kind === 'str'
              ? `Use 'to_str(...)' to convert non-string values explicitly before '+' concatenation.`
              : `Use 'to_f64(...)' or 'to_i64(...)' to convert between 'i64' and 'f64'.`
          );
          return T_ANY;
        }

        if (expr.op === '-' || expr.op === '*' || expr.op === '/' || expr.op === '%') {
          if (lt.kind === 'i64' && rt.kind === 'i64') return T_I64;
          if (lt.kind === 'f64' && rt.kind === 'f64') return T_F64;
          if (lt.kind === 'any' || rt.kind === 'any') return lt.kind === 'any' ? rt : lt;
          this.error(
            'E_ARITH_TYPE_MISMATCH',
            `Arithmetic operator '${expr.op}' requires matching 'i64' or 'f64' operands, got '${formatSemanticType(lt)}' and '${formatSemanticType(rt)}'`,
            expr.span
          );
          return T_ANY;
        }

        return T_ANY;
      }

      case 'ArrayLiteral': {
        if (expr.elements.length === 0) {
          return { kind: 'array', element: T_ANY };
        }
        const firstT = this.inferExpr(expr.elements[0], scopes, typeParams, inAsync, contractCtx);
        for (let i = 1; i < expr.elements.length; i++) {
          const et = this.inferExpr(expr.elements[i], scopes, typeParams, inAsync, contractCtx);
          if (!typesCompatible(firstT, et)) {
            this.error(
              'E_ARRAY_HOMOGENEITY',
              `Array elements must have uniform type: expected '${formatSemanticType(firstT)}', found '${formatSemanticType(et)}' at index ${i}`,
              expr.elements[i].span
            );
          }
        }
        return { kind: 'array', element: firstT };
      }

      case 'MapLiteral': {
        if (expr.entries.length === 0) {
          return { kind: 'map', key: T_STR, value: T_ANY };
        }
        const kt = this.inferExpr(expr.entries[0].key, scopes, typeParams, inAsync, contractCtx);
        const vt = this.inferExpr(expr.entries[0].value, scopes, typeParams, inAsync, contractCtx);
        if (!typesCompatible(T_STR, kt)) {
          this.error(
            'E_MAP_KEY_TYPE',
            `Map literal keys must be 'str', found '${formatSemanticType(kt)}'`,
            expr.entries[0].key.span
          );
        }
        for (let i = 1; i < expr.entries.length; i++) {
          const ek = this.inferExpr(expr.entries[i].key, scopes, typeParams, inAsync, contractCtx);
          const ev = this.inferExpr(expr.entries[i].value, scopes, typeParams, inAsync, contractCtx);
          if (!typesCompatible(kt, ek) || !typesCompatible(vt, ev)) {
            this.error(
              'E_MAP_HOMOGENEITY',
              `Map entries must have consistent key/value types`,
              expr.entries[i].key.span
            );
          }
        }
        return { kind: 'map', key: T_STR, value: vt };
      }

      case 'IndexAccessExpr': {
        const objT = this.inferExpr(expr.object, scopes, typeParams, inAsync, contractCtx);
        const idxT = this.inferExpr(expr.index, scopes, typeParams, inAsync, contractCtx);
        if (objT.kind === 'array') {
          if (!typesCompatible(T_I64, idxT)) {
            this.error(
              'E_INDEX_TYPE',
              `Array index must be 'i64', got '${formatSemanticType(idxT)}'`,
              expr.index.span
            );
          }
          return objT.element;
        }
        if (objT.kind === 'map' || objT.kind === 'state_map') {
          if (!typesCompatible(objT.key, idxT)) {
            this.error(
              'E_KEY_TYPE',
              `Map key expects '${formatSemanticType(objT.key)}', got '${formatSemanticType(idxT)}'`,
              expr.index.span
            );
          }
          return objT.value;
        }
        if (objT.kind === 'any') return T_ANY;
        this.error(
          'E_NOT_INDEXABLE',
          `Cannot index into type '${formatSemanticType(objT)}'`,
          expr.span
        );
        return T_ANY;
      }

      case 'FieldAccessExpr': {
        const objT = this.inferExpr(expr.object, scopes, typeParams, inAsync, contractCtx);
        if (objT.kind === 'struct') {
          const f = objT.fields.find((x) => x.name === expr.field);
          if (!f) {
            this.error(
              'E_UNKNOWN_FIELD',
              `${isSelfRootExpr(expr.object) ? `Contract '${objT.name}' has no state field` : `Struct '${objT.name}' has no field`} '${expr.field}'`,
              expr.span
            );
            return T_ANY;
          }
          return f.type;
        }
        if (objT.kind === 'array' && expr.field === 'length') {
          return T_I64;
        }
        if (objT.kind === 'any') return T_ANY;
        this.error(
          'E_FIELD_ON_NON_STRUCT',
          `Cannot access field '${expr.field}' on value of type '${formatSemanticType(objT)}'`,
          expr.span
        );
        return T_ANY;
      }

      case 'StructLiteral': {
        const st = this.structs.get(expr.structName);
        if (!st || st.kind !== 'struct') {
          this.error('E_UNKNOWN_STRUCT', `Unknown struct '${expr.structName}'`, expr.span);
          return T_ANY;
        }
        const provided = new Map<string, SemanticType>();
        for (const f of expr.fields) {
          const vt = this.inferExpr(f.value, scopes, typeParams, inAsync, contractCtx);
          provided.set(f.name, vt);
        }

        // Infer generic type arguments if struct has typeParams
        const bindings = new Map<string, SemanticType>();
        for (const sf of st.fields) {
          const actual = provided.get(sf.name);
          if (!actual) {
            this.error(
              'E_MISSING_STRUCT_FIELD',
              `Missing field '${sf.name}' in initialization of '${st.name}'`,
              expr.span
            );
            continue;
          }
          if (sf.type.kind === 'type_param') {
            bindings.set(sf.type.name, actual);
          }
        }

        const instantiated = substituteTypeParams(st, bindings);
        if (instantiated.kind === 'struct') {
          for (const f of expr.fields) {
            const declField = instantiated.fields.find((df) => df.name === f.name);
            if (!declField) {
              this.error(
                'E_EXTRA_STRUCT_FIELD',
                `Struct '${st.name}' has no field '${f.name}'`,
                f.span
              );
            } else {
              const actual = provided.get(f.name)!;
              if (!typesCompatible(declField.type, actual)) {
                this.error(
                  'E_FIELD_TYPE_MISMATCH',
                  `Field '${st.name}.${f.name}' expects '${formatSemanticType(declField.type)}', got '${formatSemanticType(actual)}'`,
                  f.span
                );
              }
            }
          }
        }
        return instantiated;
      }

      case 'EnumConstructExpr': {
        if (expr.enumName === 'Result') {
          if (expr.variantName !== 'Ok' && expr.variantName !== 'Err') {
            this.error('E_UNKNOWN_VARIANT', `Enum 'Result' has no variant '${expr.variantName}'`, expr.span);
            return { kind: 'result', ok: T_ANY, err: T_ANY };
          }
          if (expr.args.length !== 1) {
            this.error(
              'E_VARIANT_ARITY',
              `Variant 'Result::${expr.variantName}' expects 1 argument, got ${expr.args.length}`,
              expr.span
            );
            return { kind: 'result', ok: T_ANY, err: T_ANY };
          }
          const argT = this.inferExpr(expr.args[0], scopes, typeParams, inAsync, contractCtx);
          return expr.variantName === 'Ok'
            ? { kind: 'result', ok: argT, err: T_ANY }
            : { kind: 'result', ok: T_ANY, err: argT };
        }

        const en = this.enums.get(expr.enumName);
        if (!en || en.kind !== 'enum') {
          this.error('E_UNKNOWN_ENUM', `Unknown enum '${expr.enumName}'`, expr.span);
          return T_ANY;
        }
        const variant = en.variants.find((v) => v.name === expr.variantName);
        if (!variant) {
          this.error(
            'E_UNKNOWN_VARIANT',
            `Enum '${expr.enumName}' has no variant '${expr.variantName}'`,
            expr.span
          );
          return en;
        }
        if (expr.args.length !== variant.payload.length) {
          this.error(
            'E_VARIANT_ARITY',
            `Variant '${expr.enumName}::${expr.variantName}' expects ${variant.payload.length} argument(s), got ${expr.args.length}`,
            expr.span
          );
          return en;
        }

        const bindings = new Map<string, SemanticType>();
        for (let i = 0; i < expr.args.length; i++) {
          const argT = this.inferExpr(expr.args[i], scopes, typeParams, inAsync, contractCtx);
          const patT = variant.payload[i];
          if (patT.kind === 'type_param') {
            bindings.set(patT.name, argT);
          } else if (!typesCompatible(patT, argT)) {
            this.error(
              'E_VARIANT_ARG_TYPE',
              `Variant '${expr.enumName}::${expr.variantName}' argument ${i + 1} expects '${formatSemanticType(patT)}', got '${formatSemanticType(argT)}'`,
              expr.args[i].span
            );
          }
        }
        return substituteTypeParams(en, bindings);
      }

      case 'CallExpr': {
        const argTypes = expr.args.map((a) => this.inferExpr(a, scopes, typeParams, inAsync, contractCtx));

        // StateMap<K, V> receiver calls: receiver.get(k), receiver.set(k, v), receiver.remove(k), receiver.contains(k)
        if (
          (expr.callee === 'get' ||
            expr.callee === 'set' ||
            expr.callee === 'remove' ||
            expr.callee === 'contains') &&
          argTypes[0]?.kind === 'state_map'
        ) {
          const sm = argTypes[0];
          if (expr.callee === 'get') {
            if (argTypes.length !== 2) {
              this.error('E_CALL_ARITY', `'StateMap.get' expects 1 key argument`, expr.span);
              return sm.value;
            }
            if (!typesCompatible(sm.key, argTypes[1])) {
              this.error(
                'E_KEY_TYPE',
                `StateMap key expects '${formatSemanticType(sm.key)}', got '${formatSemanticType(argTypes[1])}'`,
                expr.args[1].span
              );
            }
            return sm.value;
          }
          if (expr.callee === 'contains') {
            if (argTypes.length !== 2) {
              this.error('E_CALL_ARITY', `'StateMap.contains' expects 1 key argument`, expr.span);
              return T_BOOL;
            }
            if (!typesCompatible(sm.key, argTypes[1])) {
              this.error(
                'E_KEY_TYPE',
                `StateMap key expects '${formatSemanticType(sm.key)}', got '${formatSemanticType(argTypes[1])}'`,
                expr.args[1].span
              );
            }
            return T_BOOL;
          }
          if (expr.callee === 'remove') {
            if (contractCtx && contractCtx.method.role === 'view') {
              this.error(
                'E_VIEW_MUTATION',
                `Read-only 'view fn ${contractCtx.method.name}' cannot call 'StateMap.remove'`,
                expr.span
              );
            }
            if (argTypes.length !== 2) {
              this.error('E_CALL_ARITY', `'StateMap.remove' expects 1 key argument`, expr.span);
              return T_VOID;
            }
            if (!typesCompatible(sm.key, argTypes[1])) {
              this.error(
                'E_KEY_TYPE',
                `StateMap key expects '${formatSemanticType(sm.key)}', got '${formatSemanticType(argTypes[1])}'`,
                expr.args[1].span
              );
            }
            return T_VOID;
          }
          // expr.callee === 'set'
          if (contractCtx && contractCtx.method.role === 'view') {
            this.error(
              'E_VIEW_MUTATION',
              `Read-only 'view fn ${contractCtx.method.name}' cannot call 'StateMap.set'`,
              expr.span
            );
          }
          if (argTypes.length !== 3) {
            this.error('E_CALL_ARITY', `'StateMap.set' expects (key, value)`, expr.span);
            return T_VOID;
          }
          if (!typesCompatible(sm.key, argTypes[1])) {
            this.error(
              'E_KEY_TYPE',
              `StateMap key expects '${formatSemanticType(sm.key)}', got '${formatSemanticType(argTypes[1])}'`,
              expr.args[1].span
            );
          }
          if (!typesCompatible(sm.value, argTypes[2])) {
            this.error(
              'E_TYPE_MISMATCH',
              `StateMap value expects '${formatSemanticType(sm.value)}', got '${formatSemanticType(argTypes[2])}'`,
              expr.args[2].span
            );
          }
          return T_VOID;
        }

        // Token primitives: token.deposit(from, amount) & token.transfer(to, amount)
        if (expr.callee === 'token.deposit') {
          if (contractCtx && contractCtx.method.role === 'view') {
            this.error(
              'E_VIEW_MUTATION',
              `Read-only 'view fn ${contractCtx.method.name}' cannot call 'token.deposit'`,
              expr.span
            );
          } else if (!contractCtx || !contractCtx.method.isPayable) {
            this.error(
              'E_NOT_PAYABLE',
              `'token.deposit' can only be called inside a 'payable' entrypoint`,
              expr.span
            );
          }
          if (argTypes.length !== 2) {
            this.error('E_CALL_ARITY', `'token.deposit' expects (signer, amount)`, expr.span);
            return T_VOID;
          }
          if (argTypes[0].kind !== 'signer' && argTypes[0].kind !== 'any') {
            this.error(
              'E_SIGNER_FORGERY',
              `'token.deposit' requires an authenticated 'signer' principal, got '${formatSemanticType(argTypes[0])}'`,
              expr.args[0].span
            );
          }
          if (!typesCompatible(T_I64, argTypes[1])) {
            this.error(
              'E_ARG_TYPE_MISMATCH',
              `'token.deposit' amount expects 'i64', got '${formatSemanticType(argTypes[1])}'`,
              expr.args[1].span
            );
          }
          return T_VOID;
        }

        if (expr.callee === 'token.transfer') {
          if (contractCtx && contractCtx.method.role === 'view') {
            this.error(
              'E_VIEW_MUTATION',
              `Read-only 'view fn ${contractCtx.method.name}' cannot call 'token.transfer'`,
              expr.span
            );
          }
          if (argTypes.length !== 2) {
            this.error('E_CALL_ARITY', `'token.transfer' expects (recipient, amount)`, expr.span);
            return T_VOID;
          }
          if (!typesCompatible(T_ADDRESS, argTypes[0])) {
            this.error(
              'E_ARG_TYPE_MISMATCH',
              `'token.transfer' recipient expects 'Address', got '${formatSemanticType(argTypes[0])}'`,
              expr.args[0].span
            );
          }
          if (!typesCompatible(T_I64, argTypes[1])) {
            this.error(
              'E_ARG_TYPE_MISMATCH',
              `'token.transfer' amount expects 'i64', got '${formatSemanticType(argTypes[1])}'`,
              expr.args[1].span
            );
          }
          return T_VOID;
        }

        // Built-in collection mutators: `push(arr, item)` or `arr.push(item)`
        if (expr.callee === 'push' || expr.callee === 'array.push') {
          if (argTypes.length !== 2 || (argTypes[0].kind !== 'array' && argTypes[0].kind !== 'any')) {
            this.error('E_CALL_ARITY', `'push' expects (Array<T>, T)`, expr.span);
            return T_VOID;
          }
          if (argTypes[0].kind === 'array' && !typesCompatible(argTypes[0].element, argTypes[1])) {
            this.error(
              'E_ARRAY_PUSH_TYPE',
              `Cannot push '${formatSemanticType(argTypes[1])}' onto '${formatSemanticType(argTypes[0])}'`,
              expr.span
            );
          }
          return T_VOID;
        }

        if (expr.callee === 'has' || expr.callee === 'map.has') {
          return T_BOOL;
        }

        // Result constructors `Ok(v)` / `Err(e)`
        if (expr.callee === 'Ok' && argTypes.length === 1) {
          return { kind: 'result', ok: argTypes[0], err: T_ANY };
        }
        if (expr.callee === 'Err' && argTypes.length === 1) {
          return { kind: 'result', ok: T_ANY, err: argTypes[0] };
        }

        // Standard library / host intrinsic
        const std = lookupStdIntrinsic(expr.callee);
        if (std) {
          if (!std.variadicAny && argTypes.length !== std.params.length) {
            this.error(
              'E_CALL_ARITY',
              `Function '${expr.callee}' expects ${std.params.length} argument(s), got ${argTypes.length}`,
              expr.span
            );
            return std.returnType;
          }
          if (!std.variadicAny) {
            for (let i = 0; i < std.params.length; i++) {
              if (!typesCompatible(std.params[i], argTypes[i])) {
                this.error(
                  'E_ARG_TYPE_MISMATCH',
                  `Argument ${i + 1} of '${expr.callee}' expects '${formatSemanticType(std.params[i])}', got '${formatSemanticType(argTypes[i])}'`,
                  expr.args[i].span
                );
              }
            }
          }
          return std.returnType;
        }

        // Contract-internal method call (`self.foo(...)` or `foo(...)` inside a contract)
        let fnSig: FunctionSignature | undefined;
        if (contractCtx) {
          const stripped = expr.callee.startsWith('self.') ? expr.callee.slice(5) : expr.callee;
          const mInfo = contractCtx.contract.methods.get(stripped);
          if (mInfo) {
            fnSig = mInfo.signature;
            if (
              contractCtx.method.role === 'view' &&
              (mInfo.role === 'entry' || mInfo.role === 'init' || mInfo.mutatesState)
            ) {
              this.error(
                'E_VIEW_MUTATION',
                `Read-only 'view fn ${contractCtx.method.name}' cannot call mutating contract method '${mInfo.name}'`,
                expr.span
              );
            }
          }
        }
        if (!fnSig) {
          fnSig = this.functions.get(expr.callee);
        }
        if (!fnSig) {
          this.error('E_UNDEFINED_FN', `Call to undefined function '${expr.callee}'`, expr.span);
          return T_ANY;
        }

        if (argTypes.length !== fnSig.params.length) {
          this.error(
            'E_CALL_ARITY',
            `Function '${fnSig.name}' expects ${fnSig.params.length} argument(s), got ${argTypes.length}`,
            expr.span
          );
          return fnSig.returnType;
        }

        // Instantiate generic type parameters recursively from call arguments
        const tpBindings = new Map<string, SemanticType>();
        for (let i = 0; i < fnSig.params.length; i++) {
          const expectedP = fnSig.params[i].type;
          const conflictParam = this.unifyGenericParam(expectedP, argTypes[i], tpBindings);
          if (conflictParam) {
            this.error(
              'E_GENERIC_CONFLICT',
              `Conflicting types inferred for type parameter '${conflictParam}' in call to '${fnSig.name}'`,
              expr.args[i].span
            );
          } else {
            const subExpected = substituteTypeParams(expectedP, tpBindings);
            if (!typesCompatible(subExpected, argTypes[i])) {
              const errCode =
                subExpected.kind === 'signer' && argTypes[i].kind !== 'signer'
                  ? 'E_SIGNER_FORGERY'
                  : 'E_ARG_TYPE_MISMATCH';
              this.error(
                errCode,
                errCode === 'E_SIGNER_FORGERY'
                  ? `Parameter '${fnSig.params[i].name}' of '${fnSig.name}' requires authenticated 'Signer<Address>', got plain '${formatSemanticType(argTypes[i])}'`
                  : `Argument '${fnSig.params[i].name}' of '${fnSig.name}' expects '${formatSemanticType(subExpected)}', got '${formatSemanticType(argTypes[i])}'`,
                expr.args[i].span
              );
            }
          }
        }

        return substituteTypeParams(fnSig.returnType, tpBindings);
      }

      case 'AwaitExpr': {
        if (!inAsync) {
          this.error(
            'E_AWAIT_OUTSIDE_ASYNC',
            `'await' can only be used inside an 'async' function`,
            expr.span
          );
        }
        return this.inferExpr(expr.operand, scopes, typeParams, inAsync, contractCtx);
      }

      case 'TryPropagateExpr': {
        const inner = this.inferExpr(expr.operand, scopes, typeParams, inAsync, contractCtx);
        if (inner.kind === 'result') {
          return inner.ok;
        }
        return inner;
      }
    }
  }

  private lookupSymbol(
    name: string,
    scopes: Array<Map<string, SymbolEntry>>
  ): SymbolEntry | undefined {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const found = scopes[i].get(name);
      if (found) return found;
    }
    return undefined;
  }

  private unifyGenericParam(
    pattern: SemanticType,
    actual: SemanticType,
    bindings: Map<string, SemanticType>
  ): string | null {
    if (actual.kind === 'any') return null;
    if (pattern.kind === 'type_param') {
      const prev = bindings.get(pattern.name);
      if (prev && !typesCompatible(prev, actual)) {
        return pattern.name;
      }
      bindings.set(pattern.name, actual);
      return null;
    }
    if (pattern.kind === 'array' && actual.kind === 'array') {
      return this.unifyGenericParam(pattern.element, actual.element, bindings);
    }
    if (pattern.kind === 'map' && actual.kind === 'map') {
      return (
        this.unifyGenericParam(pattern.key, actual.key, bindings) ||
        this.unifyGenericParam(pattern.value, actual.value, bindings)
      );
    }
    if (pattern.kind === 'result' && actual.kind === 'result') {
      return (
        this.unifyGenericParam(pattern.ok, actual.ok, bindings) ||
        this.unifyGenericParam(pattern.err, actual.err, bindings)
      );
    }
    if (
      (pattern.kind === 'struct' && actual.kind === 'struct' && pattern.name === actual.name) ||
      (pattern.kind === 'enum' && actual.kind === 'enum' && pattern.name === actual.name)
    ) {
      const len = Math.min(pattern.typeArgs.length, actual.typeArgs.length);
      for (let i = 0; i < len; i++) {
        const c = this.unifyGenericParam(pattern.typeArgs[i], actual.typeArgs[i], bindings);
        if (c) return c;
      }
    }
    return null;
  }

  private error(code: string, message: string, span: SourceSpan, hint?: string): void {
    this.diagnostics.push({
      code,
      severity: 'error',
      message,
      line: span.line,
      column: span.column,
      file: span.file,
      hint,
    });
  }
}

function isSelfRootExpr(expr: SemanticExpr): boolean {
  if (expr.kind === 'Identifier') return expr.name === 'self';
  if (expr.kind === 'FieldAccessExpr') return isSelfRootExpr(expr.object);
  if (expr.kind === 'IndexAccessExpr') return isSelfRootExpr(expr.object);
  return false;
}

function stmtsMutateContractState(stmts: SemanticStmt[]): boolean {
  for (const s of stmts) {
    switch (s.kind) {
      case 'EmitStmt':
        return true;
      case 'AssignStmt':
        if (
          (s.target.kind === 'FieldTarget' || s.target.kind === 'IndexTarget') &&
          isSelfRootExpr(s.target.object)
        ) {
          return true;
        }
        if (exprMutatesContractState(s.value)) return true;
        break;
      case 'VarStmt':
      case 'ConstStmt':
        if (exprMutatesContractState(s.decl.init)) return true;
        break;
      case 'ExprStmt':
        if (exprMutatesContractState(s.expr)) return true;
        break;
      case 'IfStmt':
        if (
          exprMutatesContractState(s.condition) ||
          stmtsMutateContractState(s.thenBranch) ||
          stmtsMutateContractState(s.elseBranch)
        ) {
          return true;
        }
        break;
      case 'WhileStmt':
        if (exprMutatesContractState(s.condition) || stmtsMutateContractState(s.body)) return true;
        break;
      case 'ForInStmt':
        if (exprMutatesContractState(s.iterable) || stmtsMutateContractState(s.body)) return true;
        break;
      case 'RepeatStmt':
        if (exprMutatesContractState(s.count) || stmtsMutateContractState(s.body)) return true;
        break;
      case 'ReturnStmt':
        if (s.value && exprMutatesContractState(s.value)) return true;
        break;
      case 'MatchStmt':
        if (
          exprMutatesContractState(s.subject) ||
          s.arms.some((a) => stmtsMutateContractState(a.body))
        ) {
          return true;
        }
        break;
      case 'CheckFailStmt':
        if (exprMutatesContractState(s.condition) || s.args.some(exprMutatesContractState)) return true;
        break;
    }
  }
  return false;
}

function exprMutatesContractState(expr: SemanticExpr): boolean {
  switch (expr.kind) {
    case 'CallExpr':
      if (expr.callee === 'token.deposit' || expr.callee === 'token.transfer') return true;
      if (
        (expr.callee === 'set' || expr.callee === 'remove') &&
        expr.args[0] &&
        isSelfRootExpr(expr.args[0])
      ) {
        return true;
      }
      return expr.args.some(exprMutatesContractState);
    case 'UnaryExpr':
    case 'AwaitExpr':
    case 'TryPropagateExpr':
      return exprMutatesContractState(expr.operand);
    case 'BinaryExpr':
      return exprMutatesContractState(expr.left) || exprMutatesContractState(expr.right);
    case 'FieldAccessExpr':
      return exprMutatesContractState(expr.object);
    case 'IndexAccessExpr':
      return exprMutatesContractState(expr.object) || exprMutatesContractState(expr.index);
    case 'ArrayLiteral':
      return expr.elements.some(exprMutatesContractState);
    case 'MapLiteral':
      return expr.entries.some((e) => exprMutatesContractState(e.key) || exprMutatesContractState(e.value));
    case 'StructLiteral':
      return expr.fields.some((f) => exprMutatesContractState(f.value));
    case 'EnumConstructExpr':
      return expr.args.some(exprMutatesContractState);
    default:
      return false;
  }
}

function collectStmtsContractCallees(stmts: SemanticStmt[], out = new Set<string>()): Set<string> {
  for (const s of stmts) {
    switch (s.kind) {
      case 'AssignStmt':
        collectExprContractCallees(s.value, out);
        break;
      case 'VarStmt':
      case 'ConstStmt':
        collectExprContractCallees(s.decl.init, out);
        break;
      case 'ExprStmt':
        collectExprContractCallees(s.expr, out);
        break;
      case 'IfStmt':
        collectExprContractCallees(s.condition, out);
        collectStmtsContractCallees(s.thenBranch, out);
        collectStmtsContractCallees(s.elseBranch, out);
        break;
      case 'WhileStmt':
        collectExprContractCallees(s.condition, out);
        collectStmtsContractCallees(s.body, out);
        break;
      case 'ForInStmt':
        collectExprContractCallees(s.iterable, out);
        collectStmtsContractCallees(s.body, out);
        break;
      case 'RepeatStmt':
        collectExprContractCallees(s.count, out);
        collectStmtsContractCallees(s.body, out);
        break;
      case 'ReturnStmt':
        if (s.value) collectExprContractCallees(s.value, out);
        break;
      case 'MatchStmt':
        collectExprContractCallees(s.subject, out);
        for (const a of s.arms) collectStmtsContractCallees(a.body, out);
        break;
      case 'CheckFailStmt':
        collectExprContractCallees(s.condition, out);
        for (const a of s.args) collectExprContractCallees(a, out);
        break;
    }
  }
  return out;
}

function collectExprContractCallees(expr: SemanticExpr, out: Set<string>): void {
  switch (expr.kind) {
    case 'CallExpr':
      out.add(expr.callee.startsWith('self.') ? expr.callee.slice(5) : expr.callee);
      for (const a of expr.args) collectExprContractCallees(a, out);
      break;
    case 'UnaryExpr':
    case 'AwaitExpr':
    case 'TryPropagateExpr':
      collectExprContractCallees(expr.operand, out);
      break;
    case 'BinaryExpr':
      collectExprContractCallees(expr.left, out);
      collectExprContractCallees(expr.right, out);
      break;
    case 'FieldAccessExpr':
      collectExprContractCallees(expr.object, out);
      break;
    case 'IndexAccessExpr':
      collectExprContractCallees(expr.object, out);
      collectExprContractCallees(expr.index, out);
      break;
    case 'ArrayLiteral':
      for (const e of expr.elements) collectExprContractCallees(e, out);
      break;
    case 'MapLiteral':
      for (const e of expr.entries) {
        collectExprContractCallees(e.key, out);
        collectExprContractCallees(e.value, out);
      }
      break;
    case 'StructLiteral':
      for (const f of expr.fields) collectExprContractCallees(f.value, out);
      break;
    case 'EnumConstructExpr':
      for (const a of expr.args) collectExprContractCallees(a, out);
      break;
  }
}
