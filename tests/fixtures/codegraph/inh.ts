interface Shape {
    area(): number;
}

abstract class BaseShape implements Shape {
    abstract area(): number;
    describe() {
        return this.area();
    }
}

class Square extends BaseShape {
    area() {
        return 1;
    }
    run() {
        super.describe();
        this.describe();
    }
}
