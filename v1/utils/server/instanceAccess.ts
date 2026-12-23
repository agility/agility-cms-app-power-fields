/**
 * Who may call the image routes.
 *
 * The browser sends the editor's Management API token (from the App SDK) and
 * the instance guid. Before a route does any work it checks that the token
 * opens that instance. The Management API host is worked out from the guid
 * here, on the server; it is never taken from the request.
 *
 * SERVER ONLY.
 */

import type { NextApiRequest } from "next"

const DEFAULT_HOST = "https://mgmt.aglty.io"

/** Region suffix of the guid -> that region's Management API. */
const REGION_HOSTS: Record<string, string> = {
	d: "https://mgmt-dev.aglty.io",
	u: "https://mgmt.aglty.io",
	us2: "https://mgmt-usa2.aglty.io",
	c: "https://mgmt-ca.aglty.io",
	e: "https://mgmt-eu.aglty.io",
	a: "https://mgmt-aus.aglty.io"
}

const VERIFY_TIMEOUT_MS = 8000

export interface InstanceAccess {
	token: string
	guid: string
	/** The Management API root for this instance. */
	baseUrl: string
}

export class AccessError extends Error {
	constructor(message: string, readonly status: 400 | 401 | 403 | 502) {
		super(message)
		this.name = "AccessError"
	}
}

export function managementBaseUrl(guid: string): string {
	const region = guid.split("-")[1]
	return (region && REGION_HOSTS[region.toLowerCase()]) || DEFAULT_HOST
}

/**
 * The token and guid a request carries: the Authorization and X-Agility-Guid
 * headers, or (for JSON routes) the same two values in the body.
 */
export function credentialsFromRequest(req: NextApiRequest, { headersOnly = false } = {}): { token?: string; guid?: string } {
	const authorization = req.headers.authorization ?? ""
	const bearer = /^bearer\s+/i.test(authorization) ? authorization.replace(/^bearer\s+/i, "").trim() : undefined
	const headerGuid = req.headers["x-agility-guid"]

	const body = !headersOnly && req.body && typeof req.body === "object" ? req.body : {}

	return {
		token: bearer || asString(body.token),
		guid: asString(Array.isArray(headerGuid) ? headerGuid[0] : headerGuid) || asString(body.guid)
	}
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined
}

/** Throws AccessError unless the token opens the instance. */
export async function verifyInstanceAccess({ token, guid }: { token?: string; guid?: string }): Promise<InstanceAccess> {
	if (!token || !guid) throw new AccessError("Missing token or guid.", 400)
	if (!/^[a-z0-9]+(-[a-z0-9]+)+$/i.test(guid) || guid.length > 40) throw new AccessError("Invalid instance guid.", 400)

	const baseUrl = managementBaseUrl(guid)

	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS)
	let status: number
	try {
		const response = await fetch(`${baseUrl}/api/v1/instance/${encodeURIComponent(guid)}/locales`, {
			headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
			cache: "no-store",
			signal: controller.signal
		})
		status = response.status
	} catch {
		throw new AccessError("The instance could not be checked.", 502)
	} finally {
		clearTimeout(timer)
	}

	if (status === 401) throw new AccessError("The token is not valid.", 401)
	if (status < 200 || status >= 300) throw new AccessError("The token does not open this instance.", 403)

	return { token, guid: guid.toLowerCase(), baseUrl }
}

/** A media folder path as the editor configures it, e.g. "/images/block-editor". */
export function mediaFolder(value: unknown, fallback = "/images/block-editor"): string {
	const folder = typeof value === "string" && value.trim() ? value.trim() : fallback
	if (folder.length > 200 || !/^[\w .\/-]+$/.test(folder) || folder.includes("..")) {
		throw new AccessError("Invalid asset folder.", 400)
	}
	return folder
}
