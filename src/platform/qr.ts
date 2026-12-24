import QRCode from "qrcode";

/** A PNG of the QR code for `text` at error correction level M, black on white with the 4-module quiet zone, `width` pixels wide. */
export async function qrPng(text: string, width = 600): Promise<{ data: Buffer; width: number }> {
  const data = await QRCode.toBuffer(text, { type: "png", errorCorrectionLevel: "M", margin: 4, width });
  // The PNG header's width: qrcode never draws narrower than one pixel per module.
  return { data, width: data.readUInt32BE(16) };
}
