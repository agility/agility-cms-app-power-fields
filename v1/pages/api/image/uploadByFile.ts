import nextConnect from "next-connect"
import type { NextApiRequest, NextApiResponse } from "next"
import * as index from "@agility/management-sdk"
import fs from "fs"
import sizeOf from "image-size"
import FormData from "form-data"
import multiparty from "multiparty"
import { getNewFileName } from "../../../utils/imageUtils"
import { AccessError, credentialsFromRequest, mediaFolder, verifyInstanceAccess } from "../../../utils/server/instanceAccess"

const MAX_FILE_BYTES = 25 * 1024 * 1024

interface ParsedForm {
	fields: Record<string, string[] | undefined>
	files: Record<string, { path: string; originalFilename: string }[] | undefined>
}

/** Reads the multipart body. Any file in it is written to a temp path. */
function parseForm(req: NextApiRequest): Promise<ParsedForm> {
	return new Promise((resolve, reject) => {
		const form = new multiparty.Form({ maxFilesSize: MAX_FILE_BYTES, maxFields: 20 })
		form.parse(req, (err: any, fields: any, files: any) => {
			if (err) reject(new AccessError("The upload could not be read.", 400))
			else resolve({ fields: fields ?? {}, files: files ?? {} })
		})
	})
}

function removeTempFiles(files: ParsedForm["files"]) {
	for (const list of Object.values(files)) {
		for (const file of list ?? []) fs.unlink(file.path, () => {})
	}
}

const handler = nextConnect<NextApiRequest, NextApiResponse>({
	onError(err, req, res) {
		console.error("[power-fields] image upload failed", err)
		res.status(500).json({ success: 0, error: "The image could not be saved." })
	}
})

/**
 * Saves an uploaded image into the instance's media.
 *
 * The editor's Management API token and the instance guid come in the
 * Authorization and X-Agility-Guid headers, so they can be checked before the
 * body (the file) is read at all.
 */
handler.post(async (req, res) => {
	let files: ParsedForm["files"] = {}

	try {
		const access = await verifyInstanceAccess(credentialsFromRequest(req, { headersOnly: true }))

		const parsed = await parseForm(req)
		files = parsed.files
		const assetFolder = mediaFolder(parsed.fields.assetFolder?.[0])

		const image = files.image?.[0]
		if (!image) throw new AccessError("No image was uploaded.", 400)

		//get the dimensions of the image
		let size
		try {
			size = sizeOf(image.path)
		} catch {
			throw new AccessError("The file is not an image.", 400)
		}

		const options = new index.Options()
		options.token = access.token
		options.baseUrl = access.baseUrl
		const client = new index.ApiClient(options)

		//build a unique filename with a timestamp
		const fileName = getNewFileName(image.originalFilename)

		const form = new FormData()
		form.append("files", fs.createReadStream(image.path), fileName)

		const uploadAsset = await client.assetMethods.upload(form as any, assetFolder, access.guid)
		return res.status(200).json({
			success: 1,
			file: {
				url: uploadAsset[0].edgeUrl,
				size
			}
		})
	} catch (err) {
		if (err instanceof AccessError) return res.status(err.status).json({ success: 0, error: err.message })
		throw err
	} finally {
		removeTempFiles(files)
	}
})

export const config = {
	api: {
		bodyParser: false
	}
}

export default handler
