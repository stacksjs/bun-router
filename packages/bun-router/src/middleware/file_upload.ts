import type { EnhancedRequest, NextFunction } from '../types'
import type { FileSecurityConfig } from './file_security'
import { existsSync, mkdirSync } from 'node:fs'
import { unlink, writeFile } from 'node:fs/promises'
import { basename, extname, resolve, sep } from 'node:path'
import { getNodeCrypto } from '../crypto'
import { BodyTooLargeError, createBoundedBodyStream } from '../request/bounded-body'
import FileSecurity from './file_security'

export interface UploadedFile {
  fieldName: string
  originalName: string
  filename: string
  path: string
  size: number
  mimetype: string
  buffer: ArrayBuffer
}

export interface FileUploadConfig extends FileSecurityConfig {
  destination?: string
  maxFileSize?: number // in bytes
  maxFiles?: number
  allowedMimeTypes?: string[]
  allowedExtensions?: string[]
  preserveOriginalName?: boolean
  generateUniqueFilename?: boolean
  createDestination?: boolean
  fieldName?: string | string[]
}

export interface FileUploadOptions extends FileUploadConfig {
  fieldName?: string | string[]
}

export default class FileUpload {
  private config: Required<Omit<FileUploadConfig, 'fieldName'>> & { fieldName?: string | string[] }
  private resolvedDestination: string

  private fileSecurity: FileSecurity

  constructor(config: FileUploadConfig = {}) {
    this.config = {
      destination: config.destination || './uploads',
      maxFileSize: config.maxFileSize || 10 * 1024 * 1024, // 10MB default
      maxFiles: config.maxFiles || 10,
      allowedMimeTypes: config.allowedMimeTypes || [],
      allowedExtensions: config.allowedExtensions || [],
      preserveOriginalName: config.preserveOriginalName ?? false,
      generateUniqueFilename: config.generateUniqueFilename ?? true,
      createDestination: config.createDestination ?? true,
      scanForMalware: config.scanForMalware ?? false,
      checkMagicNumbers: config.checkMagicNumbers ?? true,
      sanitizeFilenames: config.sanitizeFilenames ?? true,
      preventExecutableUploads: config.preventExecutableUploads ?? true,
      maxFilenameLength: config.maxFilenameLength ?? 255,
      explicitlyAllowedExtensions: config.explicitlyAllowedExtensions ?? [],
      fieldName: config.fieldName,
    }

    this.resolvedDestination = resolve(this.config.destination)
    this.fileSecurity = new FileSecurity({
      ...config,
      explicitlyAllowedExtensions: config.explicitlyAllowedExtensions,
    })

    // Create destination directory if it doesn't exist
    if (this.config.createDestination && !existsSync(this.resolvedDestination)) {
      mkdirSync(this.resolvedDestination, { recursive: true })
    }
  }

  private async cleanupWrittenFiles(paths: string[]): Promise<void> {
    await Promise.all(paths.map(p => unlink(p).catch(() => {})))
  }

  async handle(req: EnhancedRequest, next: NextFunction): Promise<Response> {
    const contentType = req.headers.get('content-type')

    if (!contentType || !contentType.includes('multipart/form-data')) {
      const response = await next()
      return response || new Response('Not Found', { status: 404 })
    }

    // Reject oversized multipart payloads before buffering (handles BOTH Content-Length and chunked streams)
    const maxTotalBytes = this.config.maxFileSize * this.config.maxFiles + 1024 * 1024
    const contentLengthHeader = req.headers.get('content-length')
    if (contentLengthHeader) {
      const contentLength = Number.parseInt(contentLengthHeader, 10)
      if (Number.isFinite(contentLength) && contentLength > maxTotalBytes) {
        return this.createErrorResponse('Upload payload exceeds maximum allowed size', 413)
      }
    }

    const uploadedFiles: UploadedFile[] = []
    const writtenPaths: string[] = []
    const fields: Record<string, any> = Object.create(null)
    const allowedFields = this.config.fieldName
      ? (Array.isArray(this.config.fieldName) ? this.config.fieldName : [this.config.fieldName])
      : null

    let formData: Awaited<ReturnType<Request['formData']>>
    try {
      if (req.body && typeof req.body.pipeThrough === 'function') {
        const boundedReq = new Request(req.url, {
          method: req.method,
          headers: req.headers,
          body: createBoundedBodyStream(req.body, maxTotalBytes),
        })
        formData = await boundedReq.formData()
      }
      else {
        formData = await req.formData()
      }
    }
    catch (error) {
      if (error instanceof BodyTooLargeError || (error instanceof Error && error.cause instanceof BodyTooLargeError)) {
        return this.createErrorResponse('Upload payload exceeds maximum allowed size', 413)
      }
      return this.createErrorResponse(
        `Malformed multipart upload: ${error instanceof Error ? error.message : 'Invalid form data'}`,
        400,
      )
    }

    try {

      for (const [key, value] of (formData as any).entries()) {
        if (value instanceof File) {
          if (allowedFields && !allowedFields.includes(key)) {
            continue
          }

          // Validate file count
          if (uploadedFiles.length >= this.config.maxFiles) {
            await this.cleanupWrittenFiles(writtenPaths)
            return this.createErrorResponse(`Maximum ${this.config.maxFiles} files allowed`, 400)
          }

          // Validate file size
          if (value.size > this.config.maxFileSize) {
            await this.cleanupWrittenFiles(writtenPaths)
            return this.createErrorResponse(
              `File ${value.name} exceeds maximum size of ${this.formatBytes(this.config.maxFileSize)}`,
              413,
            )
          }

          // Normalize MIME type (strip charset/parameters)
          const baseType = value.type.split(';')[0].trim().toLowerCase()
          if (this.config.allowedMimeTypes.length > 0) {
            if (!this.config.allowedMimeTypes.includes(baseType)) {
              await this.cleanupWrittenFiles(writtenPaths)
              return this.createErrorResponse(
                `File type ${baseType} not allowed. Allowed types: ${this.config.allowedMimeTypes.join(', ')}`,
                415,
              )
            }
          }

          // Generate safe filename and enforce destination containment
          const filename = this.generateFilename(value.name)
          if (!filename) {
            await this.cleanupWrittenFiles(writtenPaths)
            return this.createErrorResponse('Invalid filename', 400)
          }

          // Validate extension against sanitized filename
          const fileExtension = extname(filename).toLowerCase()
          if (this.config.allowedExtensions.length > 0 && !this.config.allowedExtensions.includes(fileExtension)) {
            await this.cleanupWrittenFiles(writtenPaths)
            return this.createErrorResponse(
              `File extension ${fileExtension} not allowed. Allowed extensions: ${this.config.allowedExtensions.join(', ')}`,
              415,
            )
          }

          const filePath = resolve(this.resolvedDestination, filename)
          if (!filePath.startsWith(this.resolvedDestination + sep)) {
            await this.cleanupWrittenFiles(writtenPaths)
            return this.createErrorResponse('Invalid destination path', 400)
          }

          // Convert file to buffer
          const buffer = await value.arrayBuffer()

          const uploadedFile: UploadedFile = {
            fieldName: key,
            originalName: value.name,
            filename,
            path: filePath,
            size: value.size,
            mimetype: baseType,
            buffer,
          }

          // Validate file security
          const securityCheck = this.fileSecurity.validateFile(uploadedFile)
          if (!securityCheck.isValid) {
            await this.cleanupWrittenFiles(writtenPaths)
            return this.createErrorResponse(
              `Security validation failed: ${securityCheck.errors.join(', ')}`,
              400,
            )
          }

          // Prevent concurrent overwrites when preserving original filename without UUID
          const exclusiveWrite = this.config.preserveOriginalName && !this.config.generateUniqueFilename
          try {
            await writeFile(filePath, new Uint8Array(buffer), exclusiveWrite ? { flag: 'wx' } : undefined)
          }
          catch (writeErr: any) {
            if (exclusiveWrite && writeErr?.code === 'EEXIST') {
              await this.cleanupWrittenFiles(writtenPaths)
              return this.createErrorResponse(`File ${filename} already exists`, 409)
            }
            throw writeErr
          }
          writtenPaths.push(filePath)
          uploadedFiles.push(uploadedFile)
        }
        else {
          if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
            continue
          }
          // Handle regular form fields
          if (Object.hasOwn(fields, key)) {
            // Convert to array if multiple values
            if (Array.isArray(fields[key])) {
              fields[key].push(value)
            }
            else {
              fields[key] = [fields[key], value]
            }
          }
          else {
            fields[key] = value
          }
        }
      }
    }
    catch (error) {
      await this.cleanupWrittenFiles(writtenPaths)
      return this.createErrorResponse(
        `File upload failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        500,
      )
    }

    // Attach files and fields to request
    Object.defineProperty(req, 'files', {
      value: uploadedFiles,
      writable: true,
      enumerable: true,
      configurable: true,
    })

    Object.defineProperty(req, 'file', {
      value: (fieldName: string): UploadedFile | null =>
        uploadedFiles.find(f => f.fieldName === fieldName) ?? null,
      writable: true,
      enumerable: false,
      configurable: true,
    })

    Object.defineProperty(req, 'formBody', {
      value: fields,
      writable: true,
      enumerable: true,
      configurable: true,
    })

    // Run downstream handler OUTSIDE upload try/catch so route errors propagate normally
    const response = await next()
    return response || new Response('Not Found', { status: 404 })
  }

  private generateFilename(originalName: string): string {
    // Always sanitize the filename first
    const sanitizedName = this.fileSecurity.getSafeFilename(originalName)

    if (this.config.preserveOriginalName && !this.config.generateUniqueFilename) {
      return sanitizedName
    }

    const extension = extname(sanitizedName)
    const baseName = basename(sanitizedName, extension)

    if (this.config.generateUniqueFilename) {
      const uuid = getNodeCrypto().randomUUID()
      const maxTotal = Math.min(255, this.config.maxFilenameLength)
      if (this.config.preserveOriginalName) {
        const suffix = `_${uuid}${extension}`
        const maxBase = Math.max(0, maxTotal - suffix.length)
        const trimmedBase = baseName.slice(0, maxBase)
        return trimmedBase ? `${trimmedBase}${suffix}` : `${uuid}${extension}`
      }
      return `${uuid}${extension}`
    }

    return sanitizedName
  }

  private formatBytes(bytes: number): string {
    if (bytes === 0)
      return '0 Bytes'
    const k = 1024
    const sizes = ['Bytes', 'KB', 'MB', 'GB']
    const i = Math.floor(Math.log(bytes) / Math.log(k))
    return `${Number.parseFloat((bytes / k ** i).toFixed(2))} ${sizes[i]}`
  }

  private createErrorResponse(message: string, status: number): Response {
    return new Response(
      JSON.stringify({ error: message }),
      {
        status,
        headers: { 'Content-Type': 'application/json' },
      },
    )
  }
}

// Factory function for easier usage
export function fileUpload(config: FileUploadConfig = {}): FileUpload {
  return new FileUpload(config)
}

// Specialized factory functions
export function singleFileUpload(fieldName: string, config: FileUploadConfig = {}): FileUpload {
  return new FileUpload({ ...config, fieldName, maxFiles: 1 })
}

export function multipleFileUpload(maxFiles: number = 10, config: FileUploadConfig = {}): FileUpload {
  return new FileUpload({ ...config, maxFiles })
}

export function imageUpload(config: FileUploadConfig & { allowSvg?: boolean } = {}): FileUpload {
  const { allowSvg = false, ...rest } = config
  const mimeTypes = [
    'image/jpeg',
    'image/jpg',
    'image/png',
    'image/gif',
    'image/webp',
  ]
  const extensions = ['.jpg', '.jpeg', '.png', '.gif', '.webp']
  if (allowSvg) {
    mimeTypes.push('image/svg+xml')
    extensions.push('.svg')
  }
  return new FileUpload({
    ...rest,
    allowedMimeTypes: rest.allowedMimeTypes ?? mimeTypes,
    allowedExtensions: rest.allowedExtensions ?? extensions,
    explicitlyAllowedExtensions: allowSvg
      ? [...(rest.explicitlyAllowedExtensions ?? []), '.svg']
      : rest.explicitlyAllowedExtensions,
  })
}

export function documentUpload(config: FileUploadConfig = {}): FileUpload {
  return new FileUpload({
    ...config,
    allowedMimeTypes: [
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'text/plain',
    ],
    allowedExtensions: ['.pdf', '.doc', '.docx', '.txt'],
  })
}
