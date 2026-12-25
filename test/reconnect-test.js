const assert = require('assert');
const net = require('net');
const child_process = require("child_process");
const { Hook } = require('../hook');

const port = 1940;

function startMaster(done) {
	const master = child_process.fork(`${__dirname}/testmaster`, [`--port=${port}`]);
	master.on("message", function (msg) {
		if (msg == "master::ready")
			done();
	});
	return master;
}

describe("Reconnect", function () {
	let master = null, client = null, connectCalls = 0;
	const origConnect = net.connect;
	const origSetInterval = global.setInterval;
	const origClearInterval = global.clearInterval;
	const liveIntervals = new Set();

	before(function (done) {
		net.connect = function (...args) {
			// hooks of other test files keep reconnecting to their own stopped masters
			if (args[0] === port)
				connectCalls++;
			return origConnect.apply(this, args);
		};
		global.setInterval = function (...args) {
			const id = origSetInterval(...args);
			liveIntervals.add(id);
			return id;
		};
		global.clearInterval = function (id) {
			liveIntervals.delete(id);
			return origClearInterval(id);
		};
		master = startMaster(done);
	});
	after(function (done) {
		net.connect = origConnect;
		global.setInterval = origSetInterval;
		global.clearInterval = origClearInterval;
		if (master)
			master.kill();
		if (client)
			client.stop(() => done());
		else
			done();
	});

	it("client started", function (done) {
		client = new Hook({name: 'client', port});
		client.connect();
		client.once('hook::ready', () => done());
	});
	it("retries with a delay and without piling up gc intervals while master is down", function (done) {
		master.kill();
		master.once('exit', function () {
			master = null;
			connectCalls = 0;
			setTimeout(function () {
				assert.ok(connectCalls > 0, "client retries");
				assert.ok(connectCalls < 20, `client retried ${connectCalls} times in a second`);
				// each retry connection ends with its own gc interval, at most the one of the pending retry is alive
				assert.ok(liveIntervals.size <= 1, `${liveIntervals.size} gc intervals alive`);
				done();
			}, 1000);
		});
	});
	it("reconnects when master is back", function (done) {
		let wait = 2;
		const next = () => {
			if (!(--wait))
				done();
		};
		client.once('hook::reconnected', next);
		master = startMaster(next);
	});
	it("does not retry after stop", function (done) {
		master.kill();
		master.once('exit', function () {
			master = null;
			setTimeout(function () {
				client.stop(function () {
					client = null;
					const callsAtStop = connectCalls;
					setTimeout(function () {
						assert.equal(connectCalls, callsAtStop);
						done();
					}, 500);
				});
			}, 100);
		});
	});
});

describe("First connect", function () {
	let master = null, client = null;
	after(function (done) {
		if (master)
			master.kill();
		client.stop(() => done());
	});

	it("keeps retrying until master starts", function (done) {
		let wait = 2;
		const next = () => {
			if (!(--wait))
				done();
		};
		client = new Hook({name: 'client', port});
		client.once('hook::ready', next);
		client.connect();
		setTimeout(function () {
			master = startMaster(next);
		}, 300);
	});
});

describe("Malformed packet", function () {
	let master = null, child1 = null, child2 = null;
	before(function (done) {
		master = startMaster(done);
	});
	after(function (done) {
		master.kill();
		child1.stop(() => child2.stop(() => done()));
	});

	it("drops the sender and keeps master running", function (done) {
		const socket = net.connect(port, '127.0.0.1');
		socket.on('error', () => {});
		socket.on('close', function () {
			assert.equal(master.exitCode, null);
			assert.equal(master.signalCode, null);
			done();
		});
		socket.on('connect', function () {
			const garbage = Buffer.from("not json");
			const length = Buffer.alloc(4);
			length.writeUInt32BE(garbage.length, 0);
			socket.write(Buffer.concat([length, garbage]));
		});
	});
	it("master still relays messages between clients", function (done) {
		child1 = new Hook({name: 'child1', port});
		child2 = new Hook({name: 'child2', port});
		// subscribed before connect, the subscription reaches master before child1 is ready
		child1.once('child2::someevent', function (msg) {
			assert.equal(msg, 'somedata');
			done();
		});
		child1.connect();
		child1.once('hook::ready', function () {
			child2.connect();
			child2.once('hook::ready', function () {
				child2.emit('someevent', 'somedata');
			});
		});
	});
});
