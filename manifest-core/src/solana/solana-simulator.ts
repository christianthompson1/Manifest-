import { SolanaInstructionIR, SolanaProgramIR } from './solana-ir.ts';
import { resolveFieldTarget } from './solana-validator.ts';

export interface SimulatedAccount {
  pubkey: string;
  owner: string;
  lamports: number;
  data: Record<string, any>;
  isSigner?: boolean;
}

export interface SimulationResult {
  success: boolean;
  signature: string;
  logs: string[];
  computeUnitsUsed: number;
  error?: string;
  accounts: Record<string, SimulatedAccount>;
}

const U64_MAX = (1n << 64n) - 1n;

export class SolanaSimulator {
  private accounts: Map<string, SimulatedAccount> = new Map();
  private accountAliases: Map<string, string> = new Map();
  private program?: SolanaProgramIR;
  private defaultAuthority = 'Auth1111111111111111111111111111111111111111';
  private transactions: Array<{ signature: string; from: string; to: string; amount: number; timestamp: number }> = [];

  constructor(program?: SolanaProgramIR) {
    this.program = program;
  }

  public setAccount(pubkey: string, account: SimulatedAccount) {
    this.accounts.set(pubkey, account);
  }

  public getAccount(pubkey: string): SimulatedAccount | undefined {
    return this.accounts.get(pubkey);
  }

  public createAccount(
    nameOrPubkey: string,
    lamports = 0,
    owner = 'system',
    data: Record<string, any> = {}
  ): string {
    const pubkey = nameOrPubkey.length >= 32 ? nameOrPubkey : `${nameOrPubkey}_${Math.random().toString(36).substring(2, 10)}`;
    const acc: SimulatedAccount = {
      pubkey,
      owner,
      lamports,
      data,
      isSigner: true,
    };
    this.accounts.set(pubkey, acc);
    return pubkey;
  }

  public transferLamports(
    fromPubkey: string,
    toPubkey: string,
    amount: number
  ): { success: boolean; signature: string; error?: string } {
    const fromAcc = this.accounts.get(fromPubkey);
    const toAcc = this.accounts.get(toPubkey);
    if (!fromAcc) return { success: false, signature: '', error: 'Source account not found' };
    if (!toAcc) return { success: false, signature: '', error: 'Destination account not found' };
    if (fromAcc.lamports < amount) return { success: false, signature: '', error: 'Insufficient funds' };

    fromAcc.lamports -= amount;
    toAcc.lamports += amount;
    const signature = `5K${Math.random().toString(36).substring(2, 15)}`;
    this.transactions.push({
      signature,
      from: fromPubkey,
      to: toPubkey,
      amount,
      timestamp: Date.now(),
    });
    return { success: true, signature };
  }

  public getTransactions() {
    return [...this.transactions];
  }

  public exportAccounts(): Record<string, SimulatedAccount> {
    const obj: Record<string, SimulatedAccount> = {};
    for (const [k, v] of this.accounts.entries()) {
      obj[k] = v;
    }
    return obj;
  }

  public initializeDefaultAccounts(authorityPubkey = 'Auth1111111111111111111111111111111111111111') {
    this.defaultAuthority = authorityPubkey;
    this.accounts.set(authorityPubkey, {
      pubkey: authorityPubkey,
      owner: '11111111111111111111111111111111',
      lamports: 10_000_000_000, // 10 SOL
      data: {},
      isSigner: true,
    });

    if (!this.program) return;

    for (const acc of this.program.accounts) {
      const pdaPubkey = `PDA_${acc.name}_${Math.random().toString(36).substring(2, 8)}`;
      const data: Record<string, any> = {};
      for (const field of acc.fields) {
        if (field.fieldType === 'pubkey') {
          const lower = field.name.toLowerCase();
          data[field.name] =
            lower === 'authority' || lower === 'initializer' || lower === 'owner' || lower === 'admin'
              ? authorityPubkey
              : '';
        } else if (field.fieldType === 'bool') {
          data[field.name] = false;
        } else if (field.fieldType === 'string' || field.fieldType === 'bytes') {
          data[field.name] = '';
        } else {
          data[field.name] = 0;
        }
      }
      this.accounts.set(pdaPubkey, {
        pubkey: pdaPubkey,
        owner: this.program.programId,
        lamports: 2_000_000,
        data,
      });
      this.accountAliases.set(acc.name, pdaPubkey);
    }
  }

  private findStateAccountBySchema(accountType?: string): SimulatedAccount | undefined {
    if (accountType && this.accountAliases.has(accountType)) {
      const key = this.accountAliases.get(accountType)!;
      return this.accounts.get(key);
    }
    for (const acc of this.accounts.values()) {
      if (acc.owner === this.program?.programId) return acc;
    }
    return undefined;
  }

  private resolveValue(
    token: string,
    inst: SolanaInstructionIR,
    args: Record<string, any>,
    signerPubkey: string
  ): any {
    const trimmed = token.trim();
    if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
      return trimmed.slice(1, -1);
    }
    if (trimmed.toLowerCase() === 'signer') {
      return signerPubkey;
    }
    if (trimmed in args) {
      return args[trimmed];
    }
    if (this.program) {
      const resolved = resolveFieldTarget(this.program, inst, trimmed);
      if (resolved.resolved) {
        const simAcc = this.findStateAccountBySchema(resolved.resolved.accountContext.accountType);
        if (simAcc && resolved.resolved.fieldName in simAcc.data) {
          return simAcc.data[resolved.resolved.fieldName];
        }
      }
    }
    // Fall back to searching any simulated account data directly
    for (const acc of this.accounts.values()) {
      if (acc.data && trimmed in acc.data) {
        return acc.data[trimmed];
      }
    }
    if (trimmed.toLowerCase() === 'authority' || trimmed.toLowerCase() === 'initializer') {
      return this.defaultAuthority;
    }
    return undefined;
  }

  private evaluateCondition(
    cond: string,
    inst: SolanaInstructionIR,
    args: Record<string, any>,
    signerPubkey: string
  ): boolean {
    if (/\s+and\s+/i.test(cond)) {
      return cond
        .split(/\s+and\s+/i)
        .every((part) => this.evaluateCondition(part.trim(), inst, args, signerPubkey));
    }
    if (/\s+or\s+/i.test(cond)) {
      return cond
        .split(/\s+or\s+/i)
        .some((part) => this.evaluateCondition(part.trim(), inst, args, signerPubkey));
    }

    const match = cond.match(/^(.+?)\s*(==|!=|>=|<=|>|<|=)\s*(.+)$/);
    if (!match) {
      const val = this.resolveValue(cond, inst, args, signerPubkey);
      return Boolean(val);
    }
    const lhs = this.resolveValue(match[1], inst, args, signerPubkey);
    const op = match[2] === '=' ? '==' : match[2];
    const rhs = this.resolveValue(match[3], inst, args, signerPubkey);

    if (lhs === undefined || rhs === undefined) {
      return false;
    }

    switch (op) {
      case '==':
        return lhs === rhs;
      case '!=':
        return lhs !== rhs;
      case '>=':
        return Number(lhs) >= Number(rhs);
      case '<=':
        return Number(lhs) <= Number(rhs);
      case '>':
        return Number(lhs) > Number(rhs);
      case '<':
        return Number(lhs) < Number(rhs);
      default:
        return false;
    }
  }

  private evaluateArithmetic(
    expr: string,
    inst: SolanaInstructionIR,
    args: Record<string, any>,
    signerPubkey: string
  ): any {
    const arithMatch = expr.trim().match(/^(.+?)\s*([+\-*/])\s*(.+)$/);
    if (!arithMatch) {
      return this.resolveValue(expr, inst, args, signerPubkey);
    }
    const lhs = Number(this.resolveValue(arithMatch[1], inst, args, signerPubkey));
    const op = arithMatch[2];
    const rhs = Number(this.resolveValue(arithMatch[3], inst, args, signerPubkey));
    if (!Number.isFinite(lhs) || !Number.isFinite(rhs)) {
      throw new Error(`Invalid arithmetic operand in simulation expression '${expr}'`);
    }
    const a = BigInt(Math.trunc(lhs));
    const b = BigInt(Math.trunc(rhs));
    let res: bigint;
    switch (op) {
      case '+':
        res = a + b;
        if (res > U64_MAX) throw new Error('ErrorCode::NumericalOverflow');
        break;
      case '-':
        res = a - b;
        if (res < 0n) throw new Error('ErrorCode::NumericalUnderflow');
        break;
      case '*':
        res = a * b;
        if (res > U64_MAX) throw new Error('ErrorCode::NumericalOverflow');
        break;
      case '/':
        if (b === 0n) throw new Error('ErrorCode::DivisionByZero');
        res = a / b;
        break;
      default:
        throw new Error(`Unsupported operator '${op}'`);
    }
    return Number(res);
  }

  public executeInstruction(
    instructionName: string,
    argsOrAuth?: Record<string, any> | string,
    authorityPubkey?: string
  ): SimulationResult {
    const logs: string[] = [];
    const args: Record<string, any> = typeof argsOrAuth === 'object' && argsOrAuth !== null ? argsOrAuth : {};
    const auth =
      typeof argsOrAuth === 'string'
        ? argsOrAuth
        : authorityPubkey || this.defaultAuthority;
    const progId = this.program?.programId || 'Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS';

    logs.push(`Program ${progId} invoke [1]`);
    logs.push(`Program log: Instruction: ${instructionName}`);

    const inst = this.program?.instructions.find((i) => i.name === instructionName);
    if (!inst) {
      logs.push(`Program log: Error: Instruction ${instructionName} not found`);
      return {
        success: false,
        signature: '',
        logs,
        computeUnitsUsed: 150,
        error: `Instruction not found`,
        accounts: this.getAllAccountsRecord(),
      };
    }

    // Evaluate declared requires constraints genuinely
    for (const req of inst.requires) {
      const condStr = typeof req === 'string' ? req : (req as any)?.condition || String(req);
      logs.push(`Program log: Evaluating constraint: ${condStr}`);
      if (!this.evaluateCondition(condStr, inst, args, auth)) {
        logs.push(`Program log: Error: Constraint failed: ${condStr}`);
        return {
          success: false,
          signature: '',
          logs,
          computeUnitsUsed: 200,
          error: `Constraint failed: ${condStr}`,
          accounts: this.getAllAccountsRecord(),
        };
      }
    }

    // Apply declared account mutations with checked math in simulated account state
    try {
      for (const mut of inst.mutations) {
        logs.push(`Program log: Applying mutation to ${mut.target}`);
        const newVal = this.evaluateArithmetic(mut.expression, inst, args, auth);
        let applied = false;
        if (this.program) {
          const resolved = resolveFieldTarget(this.program, inst, mut.target);
          if (resolved.resolved) {
            const simAcc = this.findStateAccountBySchema(resolved.resolved.accountContext.accountType);
            if (simAcc) {
              simAcc.data[resolved.resolved.fieldName] = newVal;
              applied = true;
            }
          }
        }
        if (!applied) {
          const fieldKey = mut.target.includes('.') ? mut.target.split('.').pop()! : mut.target;
          this.accounts.forEach((acc) => {
            if (acc.data && fieldKey in acc.data) {
              acc.data[fieldKey] = newVal;
            }
          });
        }
      }
    } catch (err: any) {
      const msg = err?.message || String(err);
      logs.push(`Program log: Error: ${msg}`);
      return {
        success: false,
        signature: '',
        logs,
        computeUnitsUsed: 320,
        error: msg,
        accounts: this.getAllAccountsRecord(),
      };
    }

    logs.push(`Program log: Instruction '${instructionName}' executed in JS simulation sandbox (not compiled SBF)`);
    logs.push(`Program ${progId} success`);

    const signature = `5K${Math.random().toString(36).substring(2, 15)}`;
    return {
      success: true,
      signature,
      logs,
      computeUnitsUsed: 450,
      accounts: this.getAllAccountsRecord(),
    };
  }

  private getAllAccountsRecord(): Record<string, SimulatedAccount> {
    const record: Record<string, SimulatedAccount> = {};
    this.accounts.forEach((acc, key) => {
      record[key] = { ...acc, data: { ...acc.data } };
    });
    return record;
  }
}
