/**
 * tests/helpers/nativeCppRunner.js
 * Portable host C++ compiler discovery and isolated temp-dir compile/run helper.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let cachedCompiler = null;

/**
 * Discovers a working C++17 compiler portably across Windows, macOS, and Linux.
 * Checks GXX_BIN, CXX, PATH entries (g++, clang++, c++), macOS Homebrew locations,
 * and standard Windows MSYS2/MinGW/LLVM install paths.
 */
export function findCppCompiler() {
    if (cachedCompiler) return cachedCompiler;

    const candidates = [];
    if (process.env.GXX_BIN) candidates.push(process.env.GXX_BIN);
    if (process.env.CXX) candidates.push(process.env.CXX);

    if (process.platform === 'win32') {
        const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
        candidates.push(
            'C:\\msys64\\ucrt64\\bin\\g++.exe',
            'C:\\msys64\\mingw64\\bin\\g++.exe',
            'C:\\ProgramData\\mingw64\\mingw64\\bin\\g++.exe',
            'C:\\mingw64\\bin\\g++.exe',
            'C:\\msys64\\clang64\\bin\\clang++.exe',
            path.join(programFiles, 'LLVM', 'bin', 'clang++.exe')
        );
    }

    candidates.push('g++', 'clang++', 'c++');

    if (process.platform === 'darwin') {
        candidates.push(
            '/opt/homebrew/bin/g++',
            '/opt/homebrew/bin/clang++',
            '/usr/local/bin/g++',
            '/usr/local/bin/clang++'
        );
    }

    for (const bin of candidates) {
        try {
            execFileSync(bin, ['--version'], { stdio: 'ignore', windowsHide: true });
            cachedCompiler = bin;
            return bin;
        } catch (_) {
            // Try next candidate
        }
    }

    throw new Error(
        'No C++ compiler found (set GXX_BIN or CXX, or install g++/clang++ and add it to PATH).'
    );
}

/**
 * Returns a process environment with the compiler's directory prepended to PATH
 * so MinGW/MSYS2/Homebrew runtime DLLs/dylibs resolve cleanly during execution.
 */
export function getCppEnv(compilerBin = findCppCompiler()) {
    const dir = path.dirname(compilerBin);
    if (!dir || dir === '.') return process.env;
    return {
        ...process.env,
        PATH: `${dir}${path.delimiter}${process.env.PATH || ''}`
    };
}

/**
 * Compiles and executes a C++17 snippet inside an isolated temp directory,
 * always removing the temp directory in a finally block.
 *
 * @param {string} name Base filename for the test source/executable.
 * @param {string} cppSource C++17 source code.
 * @param {object} [options]
 * @param {string[]} [options.includeDirs] Include directories (-I).
 * @param {string[]} [options.extraFlags] Additional compiler flags.
 * @param {boolean} [options.hostNativeTest] Define -DHOST_NATIVE_TEST (default true).
 * @param {boolean} [options.warnings] Enable -Wall -Wextra (default true).
 * @returns {string} Trimmed stdout from the executed binary.
 */
export function runCppTest(name, cppSource, options = {}) {
    const {
        includeDirs = [],
        extraFlags = [],
        hostNativeTest = true,
        warnings = true
    } = options;

    const compiler = findCppCompiler();
    const env = getCppEnv(compiler);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hypnostation-cpp-'));
    const safeName = String(name || 'test').replace(/[^a-zA-Z0-9_-]/g, '_');
    const srcPath = path.join(tmpDir, `${safeName}.cpp`);
    const exePath = path.join(tmpDir, `${safeName}${process.platform === 'win32' ? '.exe' : ''}`);

    try {
        fs.writeFileSync(srcPath, cppSource, 'utf8');
        const args = ['-std=c++17'];
        if (warnings) args.push('-Wall', '-Wextra');
        if (hostNativeTest) args.push('-DHOST_NATIVE_TEST');
        for (const f of extraFlags) args.push(f);
        for (const dir of includeDirs) args.push(`-I${dir}`);
        args.push(srcPath, '-o', exePath);

        execFileSync(compiler, args, { stdio: 'pipe', env, windowsHide: true });
        return execFileSync(exePath, [], { stdio: 'pipe', env, windowsHide: true }).toString().trim();
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}
