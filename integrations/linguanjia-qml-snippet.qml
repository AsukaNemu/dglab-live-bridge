// 示例：在 Qt/QML 弹幕工具（如林管家等）中将收到的礼物事件转发给 dglab-live-bridge
function forwardToDglab(data, plat) {
    try {
        if (!data) return
        var giftName = String(data.gift_name || data.giftName || "")
        var msgType = String(data.type || "")
        if (!giftName && msgType !== "礼物") return
        var x = new XMLHttpRequest()
        x.open("POST", "http://127.0.0.1:8925/api/event")
        x.setRequestHeader("Content-Type", "application/json; charset=utf-8")
        x.send(JSON.stringify({
            platform: String(plat || data.platform || "douyin"),
            type: msgType || "礼物",
            gift_name: giftName,
            user: String(data.user || data.nickname || "观众"),
            quantity: Number(data.quantity || data.count || 1)
        }))
    } catch (e) {}
}
