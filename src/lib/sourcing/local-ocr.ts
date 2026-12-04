import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type LocalOcrEngine = 'macos_vision' | 'windows_winrt'
export type LocalOcrResult = { texts: string[]; engine: LocalOcrEngine }

const OCR_TIMEOUT_MS = 25_000

const MACOS_JXA_SCRIPT = `
ObjC.import('Foundation');
ObjC.import('Vision');

function run(argv) {
  var texts = [];
  for (var i = 0; i < argv.length; i++) {
    var path = argv[i];
    var data = $.NSData.dataWithContentsOfFile(path);
    if (!data || data.length === 0) {
      texts.push('');
      continue;
    }
    var req = $.VNRecognizeTextRequest.alloc.init;
    req.recognitionLevel = $.VNRequestTextRecognitionLevelAccurate;
    req.usesLanguageCorrection = true;
    req.recognitionLanguages = $(['zh-Hans', 'en-US']);
    var handler = $.VNImageRequestHandler.alloc.initWithDataOptions(data, $({}));
    var err = Ref();
    var ok = handler.performRequestsError($([req]), err);
    if (!ok) {
      texts.push('');
      continue;
    }
    var results = req.results;
    var lines = [];
    if (results) {
      var count = results.count;
      for (var j = 0; j < count; j++) {
        var obs = results.objectAtIndex(j);
        var top = obs.topCandidates(1);
        if (top && top.count > 0) {
          var s = ObjC.unwrap(top.objectAtIndex(0).string);
          if (s) lines.push(s);
        }
      }
    }
    texts.push(lines.join('\\n'));
  }
  return JSON.stringify({ ok: true, texts: texts });
}
`.trim()

const WINDOWS_PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]

function Await-WinRT($op, $resultType) {
  $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
  $task.Wait() | Out-Null
  return $task.Result
}

[void][Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
[void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
[void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
[void][Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime]

$engine = $null
try {
  $lang = [Windows.Globalization.Language]::new('zh-Hans-CN')
  if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($lang)) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
  }
} catch {}
if (-not $engine) {
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
}
if (-not $engine) {
  Write-Output '{"ok":false,"reason":"no_engine"}'
  exit 0
}

$paths = ConvertFrom-Json $env:XINZHAO_OCR_PATHS
$texts = @()
foreach ($p in $paths) {
  $file = Await-WinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync($p)) ([Windows.Storage.StorageFile])
  $stream = Await-WinRT ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  try {
    $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    try {
      $ocr = Await-WinRT ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
      $lines = @()
      foreach ($line in $ocr.Lines) { $lines += $line.Text }
      $texts += ($lines -join "\`n")
    } finally { $bitmap.Dispose() }
  } finally { $stream.Dispose() }
}
ConvertTo-Json -Compress @{ ok = $true; texts = $texts }
`.trim()

function runProcess(command: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = '', stderr = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      reject(new Error('LOCAL_OCR_TIMEOUT'))
    }, OCR_TIMEOUT_MS)
    const onAbort = () => {
      try { child.kill() } catch { /* ignore */ }
      reject(signal.reason ?? new Error('LOCAL_OCR_ABORTED'))
    }
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', onAbort) }
    signal.addEventListener('abort', onAbort, { once: true })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-1000) })
    child.on('error', error => { cleanup(); reject(error) })
    child.on('exit', code => {
      cleanup()
      if (code === 0) resolve(stdout.trim())
      else reject(new Error(`LOCAL_OCR_EXIT_${code ?? 'null'}: ${stderr.trim()}`))
    })
  })
}

export function localOcrPlatformSupported(platform = process.platform, env = process.env): LocalOcrEngine | null {
  if (env.XINZHAO_DISABLE_LOCAL_OCR === '1') return null
  if (platform === 'darwin') return 'macos_vision'
  if (platform === 'win32') return 'windows_winrt'
  return null
}

/**
 * Offline system OCR for clear Canvas resume images (macOS Apple Vision & Windows WinRT OCR).
 * Always returns null on any error or unsupported environment so callers seamlessly fall back
 * to the cloud vision model without losing accuracy.
 */
export async function recognizeResumeImagesLocally(images: readonly Uint8Array[], signal: AbortSignal): Promise<LocalOcrResult | null> {
  const engine = localOcrPlatformSupported()
  if (!engine || !images.length) return null
  signal.throwIfAborted()
  const dir = await mkdtemp(join(tmpdir(), 'xinzhao-ocr-'))
  try {
    const paths = await Promise.all(images.map(async (bytes, index) => {
      const file = join(dir, `page-${index}.png`)
      await writeFile(file, bytes)
      return file
    }))
    let raw: string
    if (engine === 'macos_vision') {
      const scriptFile = join(dir, 'ocr.jxa.js')
      await writeFile(scriptFile, MACOS_JXA_SCRIPT, 'utf8')
      raw = await runProcess('/usr/bin/osascript', ['-l', 'JavaScript', scriptFile, ...paths], process.env, signal)
    } else {
      const scriptFile = join(dir, 'ocr.ps1')
      await writeFile(scriptFile, WINDOWS_PS_SCRIPT, 'utf8')
      raw = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile],
        { ...process.env, XINZHAO_OCR_PATHS: JSON.stringify(paths) }, signal)
    }
    const parsed = JSON.parse(raw)
    if (!parsed?.ok || !Array.isArray(parsed.texts) || parsed.texts.length !== images.length) return null
    return { texts: parsed.texts.map((item: unknown) => String(item ?? '')), engine }
  } catch (error) {
    if (signal.aborted) throw error
    return null
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}
