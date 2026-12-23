import type { NextApiRequest, NextApiResponse } from "next"
import * as index from "@agility/management-sdk"
import nextConnect from "next-connect"
import FormData from "form-data"
import { getNewFileName } from "../../../utils/imageUtils"
import { fetchImage, imageFileName, ImageFetchError } from "../../../utils/server/fetchImage"
import { AccessError, credentialsFromRequest, mediaFolder, verifyInstanceAccess } from "../../../utils/server/instanceAccess"

const handler = nextConnect<NextApiRequest, NextApiResponse>({
	onError(err, req, res) {
		console.error("[power-fields] image fetch failed", err)
		res.status(500).json({ success: 0, error: "The image could not be saved." })
	}
})

/**
 * Saves an image from a URL into the instance's media.
 *
 * Body: { url, assetFolder }. The editor's Management API token and the
 * instance guid come in the Authorization and X-Agility-Guid headers (the body
 * is read as a fallback). Nothing is fetched until the token is known to open
 * the instance.
 */
handler.post(async (req, res) => {
	try {
		const access = await verifyInstanceAccess(credentialsFromRequest(req))
		const assetFolder = mediaFolder(req.body?.assetFolder)

		if (typeof req.body?.url !== "string") throw new ImageFetchError("Invalid URL.")
		const image = await fetchImage(req.body.url)

		const options = new index.Options()
		options.token = access.token
		options.baseUrl = access.baseUrl
		const client = new index.ApiClient(options)

		const fileName = getNewFileName(imageFileName(image))
		const form = new FormData()
		form.append("files", image.buffer, { filename: fileName, contentType: image.contentType })

		const uploadAsset = await client.assetMethods.upload(form as any, assetFolder, access.guid)

		return res.status(200).json({
			success: 1,
			file: {
				url: uploadAsset[0].edgeUrl
			}
		})
	} catch (err) {
		if (err instanceof AccessError) return res.status(err.status).json({ success: 0, error: err.message })
		if (err instanceof ImageFetchError) {
			return res.status(400).json({ success: 0, error: "That URL could not be loaded as an image." })
		}
		throw err
	}
})

export default handler
