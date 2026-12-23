/**
 * Fetching an image from a URL the editor pasted.
 *
 * The URL, and anything it redirects to, names a host this app did not choose.
 * So every hop is http(s) only, and the connection is only made to a public
 * address: the check runs on the addresses the name resolves to at the moment
 * of connecting. The answer must be an image, within a size and a time limit.
 *
 * SERVER ONLY.
 */

import dns from "dns"
import http from "http"
import https from "https"
import { BlockList, isIP } from "net"

export class ImageFetchError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "ImageFetchError"
	}
}

export interface FetchedImage {
	buffer: Buffer
	contentType: string
	/** Where the image was finally served from, after redirects. */
	url: URL
}

export interface FetchImageOptions {
	maxBytes?: number
	maxRedirects?: number
	timeoutMs?: number
}

const PRIVATE_V4 = new BlockList()
const V4_RANGES: [string, number][] = [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4]
]
for (const [net, prefix] of V4_RANGES) PRIVATE_V4.addSubnet(net, prefix, "ipv4")

/** Public IPv6 is all inside 2000::/3, so allow that and carve out the exceptions. */
const GLOBAL_V6 = new BlockList()
GLOBAL_V6.addSubnet("2000::", 3, "ipv6")

const SPECIAL_V6 = new BlockList()
SPECIAL_V6.addSubnet("2001::", 23, "ipv6")
SPECIAL_V6.addSubnet("2001:db8::", 32, "ipv6")
SPECIAL_V6.addSubnet("2002::", 16, "ipv6")

export function isPublicAddress(address: string): boolean {
	const version = isIP(address)
	if (version === 4) return !PRIVATE_V4.check(address, "ipv4")
	if (version === 6) return GLOBAL_V6.check(address, "ipv6") && !SPECIAL_V6.check(address, "ipv6")
	return false
}

/** A site running on the developer's own machine. */
function isLocalDev(hostname: string): boolean {
	return process.env.NODE_ENV !== "production" && hostname === "localhost"
}

/**
 * dns.lookup, but it only ever hands the socket public addresses. Passed to the
 * request itself, so the address that was checked is the one connected to.
 */
function publicLookup(hostname: string, options: any, callback: any) {
	dns.lookup(hostname, { ...options, all: true }, (error, result) => {
		if (error) return callback(error)

		const addresses = result as unknown as dns.LookupAddress[]
		if (!addresses.length || !addresses.every(({ address }) => isPublicAddress(address))) {
			return callback(new ImageFetchError("The URL is not on a public host."))
		}

		if (options?.all) callback(null, addresses)
		else callback(null, addresses[0].address, addresses[0].family)
	})
}

function checkedUrl(value: string | URL): URL {
	let url: URL
	try {
		url = new URL(String(value))
	} catch {
		throw new ImageFetchError("Invalid URL.")
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") throw new ImageFetchError("Only http and https URLs are allowed.")

	// A literal address never goes through the lookup, so it is checked here.
	const host = url.hostname.replace(/^\[|\]$/g, "")
	if (isIP(host) && !isPublicAddress(host)) throw new ImageFetchError("The URL is not on a public host.")
	return url
}

function requestOnce(url: URL, timeoutMs: number): Promise<http.IncomingMessage> {
	return new Promise((resolve, reject) => {
		const client = url.protocol === "https:" ? https : http
		const request = client.request(
			url,
			{
				method: "GET",
				agent: false,
				timeout: timeoutMs,
				...(isLocalDev(url.hostname) ? {} : { lookup: publicLookup }),
				headers: {
					"User-Agent": "AgilityCMS-PowerFields/1.0 (+https://agilitycms.com)",
					Accept: "image/*"
				}
			},
			resolve
		)
		request.on("timeout", () => request.destroy(new ImageFetchError("The request timed out.")))
		request.on("error", reject)
		request.end()
	})
}

function readBody(response: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = []
		let size = 0

		response.on("data", (chunk: Buffer) => {
			size += chunk.length
			if (size > maxBytes) {
				response.destroy(new ImageFetchError("The image is too large."))
				return
			}
			chunks.push(chunk)
		})
		response.on("end", () => resolve(Buffer.concat(chunks)))
		response.on("error", reject)
		response.on("aborted", () => reject(new ImageFetchError("The connection was closed.")))
	})
}

/** GET an image. Throws ImageFetchError for anything that is not one. */
export async function fetchImage(
	target: string,
	{ maxBytes = 20 * 1024 * 1024, maxRedirects = 5, timeoutMs = 10000 }: FetchImageOptions = {}
): Promise<FetchedImage> {
	const deadline = Date.now() + timeoutMs
	let url = checkedUrl(target)

	for (let hop = 0; hop <= maxRedirects; hop++) {
		const remaining = deadline - Date.now()
		if (remaining <= 0) throw new ImageFetchError("The request timed out.")

		const response = await requestOnce(url, remaining)
		const status = response.statusCode ?? 0
		const location = response.headers.location

		if (status >= 300 && status < 400 && location) {
			response.destroy()
			url = checkedUrl(new URL(location, url))
			continue
		}

		// The socket's own timeout only covers silence; this covers a slow trickle.
		const timer = setTimeout(() => response.destroy(new ImageFetchError("The request timed out.")), Math.max(1, deadline - Date.now()))
		try {
			if (status < 200 || status >= 300) throw new ImageFetchError(`The URL answered ${status}.`)

			const contentType = String(response.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase()
			if (!contentType.startsWith("image/")) throw new ImageFetchError("The URL is not an image.")

			if (Number(response.headers["content-length"]) > maxBytes) throw new ImageFetchError("The image is too large.")

			const buffer = await readBody(response, maxBytes)
			if (!buffer.length) throw new ImageFetchError("The image is empty.")
			return { buffer, contentType, url }
		} finally {
			clearTimeout(timer)
			response.destroy()
		}
	}

	throw new ImageFetchError("Too many redirects.")
}

const EXTENSIONS: Record<string, string> = {
	"image/jpeg": "jpg",
	"image/png": "png",
	"image/gif": "gif",
	"image/webp": "webp",
	"image/avif": "avif",
	"image/svg+xml": "svg",
	"image/bmp": "bmp",
	"image/tiff": "tiff",
	"image/x-icon": "ico",
	"image/vnd.microsoft.icon": "ico"
}

/** A plain file name for the image, taken from the URL's path, always with an extension. */
export function imageFileName({ url, contentType }: Pick<FetchedImage, "url" | "contentType">): string {
	let name = url.pathname.split("/").filter(Boolean).pop() ?? ""
	try {
		name = decodeURIComponent(name)
	} catch {
		// keep the encoded form
	}
	name = name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "").slice(-80)

	if (!/\.[A-Za-z0-9]{2,5}$/.test(name)) name = `${name || "image"}.${EXTENSIONS[contentType] ?? "img"}`
	return name
}
