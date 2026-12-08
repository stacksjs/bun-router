import type { UploadedFile } from './file_upload'

export interface FileSecurityConfig {
  scanForMalware?: boolean
  checkMagicNumbers?: boolean
  sanitizeFilenames?: boolean
  preventExecutableUploads?: boolean
  maxFilenameLength?: number
  /** Explicitly permitted extensions that may override default executable blocks (e.g. `.svg` when opt-in). */
  explicitlyAllowedExtensions?: string[]
}

const EXTENSION_TO_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
}

export default class FileSecurity {
  private config: Required<FileSecurityConfig>

  // Common file signatures (magic numbers)
  private readonly FILE_SIGNATURES: Record<string, Uint8Array[]> = {
    'image/jpeg': [
      new Uint8Array([0xFF, 0xD8, 0xFF]),
    ],
    'image/png': [
      new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    ],
    'image/gif': [
      new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]),
      new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
    ],
    'application/pdf': [
      new Uint8Array([0x25, 0x50, 0x44, 0x46]),
    ],
    'application/zip': [
      new Uint8Array([0x50, 0x4B, 0x03, 0x04]),
      new Uint8Array([0x50, 0x4B, 0x05, 0x06]),
      new Uint8Array([0x50, 0x4B, 0x07, 0x08]),
    ],
    'image/webp': [
      new Uint8Array([0x52, 0x49, 0x46, 0x46]), // RIFF
    ],
  }

  // Dangerous file extensions (including SVG which can carry inline script XSS)
  private readonly EXECUTABLE_EXTENSIONS = [
    '.exe',
    '.bat',
    '.cmd',
    '.com',
    '.pif',
    '.scr',
    '.vbs',
    '.js',
    '.mjs',
    '.cjs',
    '.ts',
    '.jar',
    '.app',
    '.deb',
    '.pkg',
    '.dmg',
    '.sh',
    '.ps1',
    '.msi',
    '.dll',
    '.php',
    '.phtml',
    '.jsp',
    '.asp',
    '.aspx',
    '.py',
    '.rb',
    '.html',
    '.htm',
    '.hta',
    '.svg',
    '.svgz',
    '.wasm',
  ]

  constructor(config: FileSecurityConfig = {}) {
    this.config = {
      scanForMalware: config.scanForMalware ?? false,
      checkMagicNumbers: config.checkMagicNumbers ?? true,
      sanitizeFilenames: config.sanitizeFilenames ?? true,
      preventExecutableUploads: config.preventExecutableUploads ?? true,
      maxFilenameLength: config.maxFilenameLength ?? 255,
      explicitlyAllowedExtensions: (config.explicitlyAllowedExtensions ?? []).map(e => e.toLowerCase()),
    }
  }

  validateFile(file: UploadedFile): { isValid: boolean, errors: string[] } {
    const errors: string[] = []

    // Check filename length
    if (file.originalName.length > this.config.maxFilenameLength) {
      errors.push(`Filename too long (max ${this.config.maxFilenameLength} characters)`)
    }

    // Check for dangerous filename patterns (but don't reject if we're sanitizing)
    const sanitizedName = this.sanitizeFilename(file.originalName)
    if (this.config.sanitizeFilenames) {
      // Only error if sanitization results in empty filename
      if (!sanitizedName || sanitizedName.length === 0) {
        errors.push('Filename is invalid or empty after sanitization')
      }
    }

    // Check for executable files against BOTH original and post-sanitization names
    // (prevents trailing-dot bypasses like "payload.exe.")
    if (this.config.preventExecutableUploads) {
      const rawExtension = this.getFileExtension(file.originalName).toLowerCase()
      const sanitizedExtension = this.getFileExtension(sanitizedName).toLowerCase()
      const isAllowedRaw = this.config.explicitlyAllowedExtensions.includes(rawExtension)
      const isAllowedSanitized = this.config.explicitlyAllowedExtensions.includes(sanitizedExtension)
      if (
        (this.EXECUTABLE_EXTENSIONS.includes(rawExtension) && !isAllowedRaw)
        || (this.EXECUTABLE_EXTENSIONS.includes(sanitizedExtension) && !isAllowedSanitized)
      ) {
        errors.push('Executable files are not allowed')
      }
    }

    // Validate file signature (magic numbers) against BOTH declared MIME and extension
    if (this.config.checkMagicNumbers) {
      const isValidSignature = this.validateFileSignature(file, sanitizedName)
      if (!isValidSignature) {
        errors.push('File signature does not match declared MIME type')
      }
    }

    // Basic malware scan (simple heuristics)
    if (this.config.scanForMalware) {
      const malwareDetected = this.basicMalwareScan(file)
      if (malwareDetected) {
        errors.push('Potential malware detected')
      }
    }

    return {
      isValid: errors.length === 0,
      errors,
    }
  }

  private matchesSignatureForMime(normalizedMime: string, fileBuffer: Uint8Array): boolean {
    const signatures = this.FILE_SIGNATURES[normalizedMime]
    if (!signatures) {
      return true
    }

    if (normalizedMime === 'image/webp') {
      // Must match RIFF....WEBP
      if (fileBuffer.length < 12)
        return false
      return fileBuffer[0] === 0x52 && fileBuffer[1] === 0x49 && fileBuffer[2] === 0x46 && fileBuffer[3] === 0x46
        && fileBuffer[8] === 0x57 && fileBuffer[9] === 0x45 && fileBuffer[10] === 0x42 && fileBuffer[11] === 0x50
    }

    return signatures.some((signature) => {
      if (fileBuffer.length < signature.length)
        return false

      for (let i = 0; i < signature.length; i++) {
        if (fileBuffer[i] !== signature[i])
          return false
      }
      return true
    })
  }

  private validateFileSignature(file: UploadedFile, sanitizedName: string): boolean {
    const rawMime = file.mimetype.split(';')[0].trim().toLowerCase()
    const normalizedMime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime
    const ext = this.getFileExtension(sanitizedName || file.originalName).toLowerCase()
    const extMime = EXTENSION_TO_MIME[ext]

    // If both MIME and extension map to known signature types, they must agree
    if (extMime && this.FILE_SIGNATURES[normalizedMime] && extMime !== normalizedMime) {
      return false
    }

    const fileBuffer = new Uint8Array(file.buffer.slice(0, 16)) // Check first 16 bytes

    if (this.FILE_SIGNATURES[normalizedMime] && !this.matchesSignatureForMime(normalizedMime, fileBuffer)) {
      return false
    }

    // Also enforce magic bytes implied by the file extension (stops `fake.png` uploaded as `application/octet-stream`)
    if (extMime && extMime !== normalizedMime && !this.matchesSignatureForMime(extMime, fileBuffer)) {
      return false
    }

    return true
  }

  private sanitizeFilename(filename: string): string {
    // Strip any directory components across POSIX and Windows separators first
    const leaf = filename.replace(/\\/g, '/').split('/').pop() ?? ''

    // Strip Unicode bidirectional control characters (prevents RTLO extension spoofing)
    const noBidi = leaf.replace(/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/gu, '')

    // Remove or replace ALL dangerous characters globally
    let cleaned = noBidi
      // eslint-disable-next-line no-control-regex
      .replace(/[<>:"/\\|?*\u0000-\u001F\u007F]/gu, '_')
      .replace(/\.\.+/g, '.') // Collapse consecutive dots
      .replace(/^\.+/, '') // Remove leading dots
      .replace(/\.+$/, '') // Remove trailing dots
      .replace(/\s+/g, '_') // Replace spaces with underscores

    // Neutralize Windows reserved device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9)
    const firstDot = cleaned.indexOf('.')
    const basePart = firstDot === -1 ? cleaned : cleaned.slice(0, firstDot)
    if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(basePart)) {
      cleaned = `_${cleaned}`
    }

    // Truncate while preserving the extension (so `.html` is never chopped into `.htm`/`.sh`)
    const maxLen = this.config.maxFilenameLength
    if (cleaned.length > maxLen) {
      const ext = this.getFileExtension(cleaned)
      if (ext && ext.length < maxLen) {
        const stemBudget = maxLen - ext.length
        cleaned = `${cleaned.slice(0, stemBudget)}${ext}`
      }
      else {
        cleaned = cleaned.slice(0, maxLen)
      }
    }

    return cleaned
  }

  private getFileExtension(filename: string): string {
    const lastDotIndex = filename.lastIndexOf('.')
    return lastDotIndex === -1 ? '' : filename.substring(lastDotIndex)
  }

  private basicMalwareScan(file: UploadedFile): boolean {
    // Simple heuristic-based malware detection
    const buffer = new Uint8Array(file.buffer)
    const content = new TextDecoder('utf-8', { fatal: false }).decode(buffer)

    // Stateless regexes (no /g flag with .test())
    const malwarePatterns = [
      /eval\s*\(/i,
      /document\.write/i,
      /window\.location/i,
      /<script[^>]*>/i,
      /javascript:/i,
      /vbscript:/i,
      /onload\s*=/i,
      /onerror\s*=/i,
    ]

    return malwarePatterns.some(pattern => pattern.test(content))
  }

  // Utility method to get safe filename
  getSafeFilename(originalName: string): string {
    return this.sanitizeFilename(originalName)
  }

  // Check if file type is allowed based on whitelist (handles MIME parameters & type/* wildcards)
  isAllowedFileType(mimetype: string, allowedTypes: string[]): boolean {
    if (allowedTypes.length === 0)
      return true
    const essence = mimetype.split(';')[0]!.trim().toLowerCase()
    if (!essence)
      return false
    return allowedTypes.some((raw) => {
      const allowed = raw.split(';')[0]!.trim().toLowerCase()
      if (allowed === '*/*' || allowed === essence)
        return true
      if (allowed.endsWith('/*')) {
        return essence.startsWith(allowed.slice(0, -1))
      }
      return false
    })
  }

  // Check file size limits
  isWithinSizeLimit(fileSize: number, maxSize: number): boolean {
    return fileSize <= maxSize
  }
}

export function createFileSecurity(config: FileSecurityConfig = {}): FileSecurity {
  return new FileSecurity(config)
}
