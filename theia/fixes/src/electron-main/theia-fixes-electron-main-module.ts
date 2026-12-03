import { RpcConnectionHandler } from '@theia/core/lib/common/messaging/proxy-factory';
import { ElectronConnectionHandler } from '@theia/core/lib/electron-main/messaging/electron-connection-handler';
import { ContainerModule } from '@theia/core/shared/inversify';
import { HotExitBackupService, HotExitBackupServicePath } from '../common/hot-exit-protocol';
import { HotExitBackupServiceImpl } from './hot-exit-backup-service';
import { DraggableWindowPlacementPath, DraggableWindowPlacementService } from '../common/window-placement-protocol';
import { DraggableWindowPlacementServiceImpl } from './draggable-window-placement-service';
import { ElevatedSaveService, ElevatedSaveServicePath } from '../common/elevated-save-protocol';
import { ElevatedSaveServiceImpl } from './elevated-save-service';

export default new ContainerModule(bind => {
	bind(ElevatedSaveServiceImpl).toSelf().inSingletonScope();
	bind(ElectronConnectionHandler).toDynamicValue(context =>
		new RpcConnectionHandler<ElevatedSaveService>(ElevatedSaveServicePath, () => context.container.get(ElevatedSaveServiceImpl))
	).inSingletonScope();

	bind(HotExitBackupServiceImpl).toSelf().inSingletonScope();
	bind(ElectronConnectionHandler).toDynamicValue(context =>
		new RpcConnectionHandler<HotExitBackupService>(HotExitBackupServicePath, () => context.container.get(HotExitBackupServiceImpl))
	).inSingletonScope();

	bind(DraggableWindowPlacementServiceImpl).toSelf().inSingletonScope();
	bind(ElectronConnectionHandler).toDynamicValue(context =>
		new RpcConnectionHandler<DraggableWindowPlacementService>(DraggableWindowPlacementPath, () =>
			context.container.get(DraggableWindowPlacementServiceImpl)
		)
	).inSingletonScope();
});
