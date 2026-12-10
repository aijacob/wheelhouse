// Broadcast Upload Extension: streams this iPhone's screen to the Wheelhouse
// app while a broadcast is running. Frames go over a local Unix socket in the
// shared App Group container to flutter_webrtc's broadcast capturer, which
// feeds them into the encrypted WebRTC session. Nothing leaves the device
// except through that session.

import ReplayKit

private enum Constants {
    static let appGroupIdentifier = "group.ae.oldport.wheelhouse"
}

class SampleHandler: RPBroadcastSampleHandler {
    private var clientConnection: SocketConnection?
    private var uploader: SampleUploader?
    private var frameCount = 0

    var socketFilePath: String {
        let shared = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: Constants.appGroupIdentifier)
        return shared?.appendingPathComponent("rtc_SSFD").path ?? ""
    }

    override init() {
        super.init()
        if let connection = SocketConnection(filePath: socketFilePath) {
            clientConnection = connection
            setupConnection()
            uploader = SampleUploader(connection: connection)
        }
    }

    override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
        frameCount = 0
        DarwinNotificationCenter.shared.postNotification(.broadcastStarted)
        openConnection()
    }

    override func broadcastPaused() {}
    override func broadcastResumed() {}

    override func broadcastFinished() {
        DarwinNotificationCenter.shared.postNotification(.broadcastStopped)
        clientConnection?.close()
    }

    override func processSampleBuffer(_ sampleBuffer: CMSampleBuffer, with sampleBufferType: RPSampleBufferType) {
        guard sampleBufferType == .video else { return }
        frameCount += 1
        // About 15 fps is plenty for viewing and keeps the extension under
        // its 50 MB memory limit.
        if frameCount % 2 == 0 {
            uploader?.send(sample: sampleBuffer)
        }
    }

    private func setupConnection() {
        clientConnection?.didClose = { [weak self] error in
            if let error = error {
                self?.finishBroadcastWithError(error)
            } else {
                let info = [NSLocalizedFailureReasonErrorKey: "Wheelhouse stopped sharing this screen."]
                self?.finishBroadcastWithError(NSError(domain: RPRecordingErrorDomain, code: 10001, userInfo: info))
            }
        }
    }

    private func openConnection() {
        let queue = DispatchQueue(label: "broadcast.connectTimer")
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now(), repeating: .milliseconds(100), leeway: .milliseconds(500))
        timer.setEventHandler { [weak self] in
            guard self?.clientConnection?.open() == true else { return }
            timer.cancel()
        }
        timer.resume()
    }
}
