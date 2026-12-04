import 'local_store.dart';

/// No file system here (browser): the app falls back to the demo.
Future<LocalStore?> openDeviceStore({
  String namespace = 'rembo',
  bool requireEncryption = false,
}) async => null;
