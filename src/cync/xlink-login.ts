/** APK 6.20.0 PacketEncoder.doLoginBuffer, validated in Issue 46 diagnostic trials. */
export function buildXlinkLoginCode(userId: string, authorize: string, resource: string): Uint8Array {
	if (!/^\d+$/.test(userId) || !Number.isSafeInteger(Number(userId)) || Number(userId) <= 0 || Number(userId) > 0xffffffff
		|| !authorize || !/^[\x20-\x7e]+$/.test(authorize) || !/^[0-9a-f]{16}$/.test(resource)) {
		throw new Error('Invalid Xlink login fields');
	}
	const auth = Buffer.from(authorize, 'ascii');
	if (auth.length > 65535) {
		throw new Error('Invalid Xlink authorization length');
	}
	const identity = Buffer.from(resource, 'ascii');
	const body = Buffer.alloc(11 + auth.length + identity.length);
	body[0] = 3; body.writeUInt32BE(Number(userId), 1); body.writeUInt16BE(auth.length, 5);
	auth.copy(body, 7); body[7 + auth.length] = 2; // Literal SDK field; no undocumented semantics assumed.
	body.writeUInt16BE(180, 8 + auth.length); body[10 + auth.length] = identity.length; identity.copy(body, 11 + auth.length);
	const header = Buffer.alloc(5); header[0] = 0x13; header.writeUInt32BE(body.length, 1);
	return Buffer.concat([header, body]);
}
/** Recover only validated account-bound legacy cache material; never transmit cached login frames. */
export function cachedXlinkAuthorize(userId: string, encoded?: string): string | undefined {
	if (!encoded) {
		return undefined;
	}
	const packet = Buffer.from(encoded, 'base64');
	if (packet.length < 15 || packet[0] !== 0x13 || packet.readUInt32BE(1) !== packet.length - 5
		|| packet[5] !== 3 || packet.readUInt32BE(6) !== Number(userId)) {
		return undefined;
	}
	const length = packet.readUInt16BE(10);
	if (packet.length !== 15 + length || packet.subarray(12 + length).toString('hex') !== '0000b4') {
		return undefined;
	}
	const bytes = packet.subarray(12, 12 + length);
	if (bytes.some(byte => byte < 0x20 || byte > 0x7e)) {
		return undefined;
	}
	const authorize = bytes.toString('ascii');
	return authorize && /^[\x20-\x7e]+$/.test(authorize) ? authorize : undefined;
}
