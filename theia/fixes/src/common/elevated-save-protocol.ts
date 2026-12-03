export const ElevatedSaveService = Symbol('ElevatedSaveService');
export const ElevatedSaveServicePath = '/services/theia-fixes/elevated-save';

export interface ElevatedSaveService {
	write(uri: string, content: string, encoding: string, expectedMtime: number, windowId: number): Promise<void>;
}
